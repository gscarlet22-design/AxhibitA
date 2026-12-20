import { app, BrowserWindow, MessageChannelMain, type MessagePortMain } from 'electron'
import { existsSync } from 'node:fs'
import { rename, rm, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { canPackYuvOutput, even, fastTrimArgs, frameBytes as rawFrameBytes, keyframeAtOrBefore, renderDecodeArgs, renderEncodeArgs, yuvTransportFor } from '../shared/ffmpeg/args'
import { MAX_REDACTION_BOXES } from '../shared/constants'
import { sanitizeStem, uniqueStem } from '../shared/files'
import type { ExportRequest, ExportResult, RenderSpec, SnapshotRequest } from '../shared/ipc'
import { planFromFootprint, sampleTimes, viewFootprint } from '../shared/export/footprint'
import { maxUpscale } from '../shared/zoom'
import { buildManifest } from '../shared/manifest/build'
import type { Operation } from '../shared/manifest/schema'
import { toLocalIso, wallClockAt } from '../shared/time'
import type { Box, MediaInfo } from '../shared/types'
import type { JobContext } from './jobs'
import { chooseEncoder, getFfmpegVersion, getRecording, hashPath, keyframes, sha256File } from './library'
import { log } from './log'
import { ffmpegPath, killTree, lastLines, runFfmpegWithProgress, spawn, WIN_OPTS } from './proc'
import { getStore } from './store'
import { getSignedResult } from './verify'

const MANIFEST_SUFFIX = '.manifest.json'

function osUser(): string {
  try {
    return userInfo().username
  } catch {
    return 'unknown'
  }
}

/** Output names being written right now, so two exports started together can't pick the same one. */
const reserved = new Set<string>()

function resolveOutput(dir: string, stem: string, ext: string): { out: string; manifest: string } {
  const s = uniqueStem(sanitizeStem(stem), [ext, ext + MANIFEST_SUFFIX, '.partial' + ext], (f) => existsSync(join(dir, f)) || reserved.has(join(dir, f).toLowerCase()))
  return { out: join(dir, s + ext), manifest: join(dir, s + ext + MANIFEST_SUFFIX) }
}

/** The renderer can only draw so many boxes: refuse rather than leave one silently unredacted. */
function assertBoxLimit(req: { redactions: ExportRequest['redactions'] }) {
  const n = req.redactions.filter((r) => r.enabled && r.keyframes.length).length
  if (n > MAX_REDACTION_BOXES) throw new Error(`This recording has ${n} redaction boxes; at most ${MAX_REDACTION_BOXES} can be applied. Nothing was exported.`)
}

/** Guard: outputs must never land on top of a source file. */
function assertNotSource(out: string, src: string) {
  if (out.toLowerCase() === src.toLowerCase()) throw new Error('Refusing to write over the source file')
}

function wall(src: MediaInfo, t: number): string | null {
  const d = wallClockAt(src.wallClockStart, t)
  return d ? toLocalIso(d) : null
}

function viewOperations(req: ExportRequest, srcW: number, srcH: number): Operation[] {
  const ops: Operation[] = []
  const v = req.view
  if (v.kind === 'crop') ops.push({ type: 'crop', rect: v.rect })
  if (v.kind === 'current') {
    if (v.view.mode === 'normal') {
      if (v.view.normal.zoom !== 1 || v.view.normal.centerX !== 0.5 || v.view.normal.centerY !== 0.5) ops.push({ type: 'digital_zoom', view: { ...v.view.normal } })
    } else {
      const mode = v.view.mode
      const view = mode === 'ptz' ? v.view.ptz : mode === 'quad' ? v.view.quad : v.view.pano
      ops.push({ type: 'dewarp', mode, calibration: { ...(v.calib ?? {}) }, view })
    }
  }
  if (v.kind === 'view-path') ops.push({ type: 'dewarp', mode: 'view_path', calibration: { ...v.calib }, view: { keyframes: v.keyframes } })
  if (v.kind === 'zoom-path') {
    const times = sampleTimes(v.path.keyframes.map((k) => k.tSec), req.inSec, req.outSec)
    ops.push({
      type: 'zoom_path',
      aspect: v.path.aspect,
      keyframes: v.path.keyframes.map((k) => ({ tSec: k.tSec, cxPx: k.value.cxPx, cyPx: k.value.cyPx, hPx: k.value.hPx })),
      interpolation: 'window height in log space, center linear in source px, ease-in-out; window clamped inside the frame; held before the first and after the last keyframe',
      maxUpscale: Math.round(maxUpscale(v.path, even(req.outH), times, srcW, srcH) * 1000) / 1000
    })
  }
  const red = req.redactions.filter((r) => r.enabled && r.keyframes.length)
  if (red.length || req.redactOutside) ops.push({ type: 'redaction', tracks: red, mode: req.redactOutside ? 'outside' : 'inside', outsideStyle: req.redactOutside ?? null })
  if (req.overlay.timestamp || req.overlay.cameraName || req.overlay.customText) {
    ops.push({ type: 'overlay', timestamp: req.overlay.timestamp, cameraName: req.overlay.cameraName, customText: req.overlay.customText })
  }
  return ops
}

/** Whether a request can use stream copy (no pixel changes at all). */
export function canFastTrim(req: ExportRequest): boolean {
  const pixelOps = viewOperations(req, 1, 1).length > 0
  return req.trimMode === 'fast' && req.view.kind === 'original' && !pixelOps
}

export async function exportClip(req: ExportRequest, ctx: JobContext): Promise<ExportResult> {
  assertBoxLimit(req)
  const src = getRecording(req.recordingId)
  if (!src.video) throw new Error('No video stream')
  if (!(req.outSec > req.inSec)) throw new Error('Out point must be after in point')
  if (req.view.kind === 'zoom-path') {
    if (!req.view.path.keyframes.length) throw new Error('The zoom path has no keyframes')
    if (Math.abs(even(req.outW) / even(req.outH) - req.view.path.aspect) > 0.01) throw new Error('Output size must match the zoom path aspect ratio')
  }
  const { out, manifest } = resolveOutput(req.outputDir, req.fileStem, '.mp4')
  assertNotSource(out, src.path)
  reserved.add(out.toLowerCase())
  try {
    return await exportTo(req, ctx, src, out, manifest)
  } finally {
    reserved.delete(out.toLowerCase())
  }
}

async function exportTo(req: ExportRequest, ctx: JobContext, src: MediaInfo & { id: string }, out: string, manifest: string): Promise<ExportResult> {
  if (!src.video) throw new Error('No video stream')
  // Encode into a temporary name so an interrupted export never leaves a plausible-looking clip behind.
  const partial = out.replace(/\.mp4$/, '.partial.mp4')

  ctx.progress(0, 'Hashing source')
  const srcHash = await sha256File(src.id)
  const ops: Operation[] = []
  const argsLog: string[][] = []
  let encoderName: string | null = null
  let outW = src.video.width
  let outH = src.video.height
  let actualIn = req.inSec
  let actualOut = req.outSec
  const fps = src.video.fps > 0 ? Math.round(src.video.fps * 1000) / 1000 : 15

  try {
    if (canFastTrim(req)) {
      const keys = await keyframes(src.id)
      actualIn = keyframeAtOrBefore(keys, req.inSec)
      const args = fastTrimArgs({ src: src.path, out: partial, inSec: actualIn, durSec: req.outSec - actualIn, includeAudio: req.includeAudio && !!src.audio })
      argsLog.push(args)
      ctx.progress(0.02, 'Copying')
      await runFfmpegWithProgress(args, req.outSec - actualIn, ctx)
    } else {
      outW = even(req.outW)
      outH = even(req.outH)
      const enc = await chooseEncoder({ w: outW, h: outH })
      encoderName = enc
      const { decodeArgs, encodeArgs } = await renderPipeline(req, src, enc, fps, partial, ctx)
      argsLog.push(decodeArgs, encodeArgs)
      ops.push({ type: 'encode', videoCodec: 'h264', encoder: enc, normalizedFps: fps, audio: req.includeAudio && src.audio ? 'aac 128k' : null })
    }
    await rename(partial, out)
  } catch (err) {
    await rm(partial, { force: true })
    throw err
  }
  // the manifest records the final file name, not the temporary one
  for (const a of argsLog) {
    const i = a.indexOf(partial)
    if (i >= 0) a[i] = out
  }

  ops.unshift(...viewOperations(req, src.video.width, src.video.height))
  ops.unshift({
    type: 'trim',
    mode: canFastTrim(req) ? 'fast' : 'exact',
    requestedInSec: req.inSec,
    requestedOutSec: req.outSec,
    actualInSec: actualIn,
    actualOutSec: actualOut,
    wallClockIn: wall(src, actualIn),
    wallClockOut: wall(src, actualOut)
  })

  try {
    ctx.progress(0.99, 'Writing manifest')
    const st = await stat(out)
    const outHash = await hashPath(out)
    const m = buildManifest({
      appVersion: app.getVersion(),
      ffmpegVersion: getFfmpegVersion(),
      encoder: encoderName,
      createdAt: new Date(),
      osUser: osUser(),
      operatorName: getStore().get('settings').operatorName || null,
      source: src,
      sourceSha256: srcHash,
      signedVideo: getSignedResult(src.id),
      operations: ops,
      ffmpegArgs: argsLog,
      output: { fileName: out.split(/[\\/]/).pop()!, sizeBytes: st.size, sha256: outHash, width: outW, height: outH, fps, durationSec: actualOut - actualIn },
      notes: req.notes
    })
    await writeFile(manifest, JSON.stringify(m, null, 2), { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    await rm(out, { force: true })
    await rm(manifest, { force: true })
    throw err
  }
  return { outputPath: out, manifestPath: manifest }
}

/** Decide what the decoder should hand the renderer: the source region needed and at what size. */
export function planDecode(req: ExportRequest, srcW: number, srcH: number): { rect: Box; decW: number; decH: number } {
  const full: Box = { x: 0, y: 0, w: srcW, h: srcH }
  const cap = (r: Box, maxPixels: number) => {
    const scale = Math.min(1, Math.sqrt(maxPixels / (r.w * r.h)))
    return { rect: r, decW: even(r.w * scale), decH: even(r.h * scale) }
  }
  if (req.view.kind === 'original') return cap(full, Math.max(req.outW * req.outH * 2, 1))
  // Decode only the region the view samples, at only the detail it needs (frames cross IPC as RGBA, so
  // pixels decoded are the main export cost). Redaction boxes are in source px and the shader offsets by
  // srcRect, so cropping is safe with redactions; the pad covers pixelate/blur sampling at the crop edge.
  const fp = viewFootprint(req.view, srcW, srcH, even(req.outW), even(req.outH), req.inSec, req.outSec)
  const p = planFromFootprint(fp, srcW, srcH, 12e6, req.redactions.length ? 64 : 16)
  return { rect: p.rect, decW: even(p.rect.w * p.scale), decH: even(p.rect.h * p.scale) }
}

interface PipelineResult {
  decodeArgs: string[]
  encodeArgs: string[]
}

async function renderPipeline(req: ExportRequest, src: MediaInfo, enc: Parameters<typeof renderEncodeArgs>[0]['enc'], fps: number, out: string, ctx: JobContext): Promise<PipelineResult> {
  const v = src.video!
  const dur = req.outSec - req.inSec
  const plan = planDecode(req, v.width, v.height)
  const outW = even(req.outW)
  const outH = even(req.outH)
  // Frames travel as planar YUV 4:2:0 in the source's own range (no conversion in FFmpeg) and come back as
  // BT.709 yuv420p made on the GPU: 2.7× fewer bytes than RGBA each way. RGBA remains as the fallback (output
  // sizes the GPU packer can't lay out) and for comparison (AXHIBIT_RGBA_FRAMES=1).
  const legacy = process.env.AXHIBIT_RGBA_FRAMES === '1'
  const yuv = yuvTransportFor(v)
  const inFmt = legacy ? 'rgba' : yuv.pixFmt
  const outFmt = !legacy && canPackYuvOutput(outW, outH) ? 'yuv420p' : 'rgba'
  const vf: string[] = []
  const decodeBase = renderDecodeArgs({ src: src.path, inSec: req.inSec, durSec: dur, fps, pixFmt: inFmt })
  // insert crop + scale ahead of the fps/format filters when we decode a sub-region or downscale
  const vfIndex = decodeBase.indexOf('-vf') + 1
  if (plan.rect.x !== 0 || plan.rect.y !== 0 || plan.rect.w !== v.width || plan.rect.h !== v.height) vf.push(`crop=${plan.rect.w}:${plan.rect.h}:${plan.rect.x}:${plan.rect.y}`)
  if (plan.decW !== plan.rect.w || plan.decH !== plan.rect.h) vf.push(`scale=${plan.decW}:${plan.decH}:flags=bicubic`)
  decodeBase[vfIndex] = [...vf, decodeBase[vfIndex]].join(',')
  const decodeArgs = decodeBase
  const encodeArgs = renderEncodeArgs({ src: src.path, out, inSec: req.inSec, durSec: dur, w: outW, h: outH, fps, enc, includeAudio: req.includeAudio && !!src.audio, inPixFmt: outFmt })

  const spec: RenderSpec = {
    srcW: v.width,
    srcH: v.height,
    srcRect: plan.rect,
    decW: plan.decW,
    decH: plan.decH,
    outW,
    outH,
    frames: { in: inFmt, out: outFmt, fullRange: yuv.fullRange, matrix: yuv.matrix },
    fps,
    inSec: req.inSec,
    view: req.view,
    redactions: req.redactions,
    redactOutside: req.redactOutside ?? null,
    overlay: req.overlay,
    cameraName: src.cameraName ?? null,
    wallClockStart: src.wallClockStart ?? null,
    wallClockApprox: src.wallClockApprox
  }

  const totalFrames = Math.max(1, Math.round(dur * fps))
  const win = await openRenderWindow()
  const { port1, port2 } = new MessageChannelMain()
  win.webContents.postMessage('render:port', null, [port2])
  port1.start()

  log(`render decode ${JSON.stringify(decodeArgs)}`)
  log(`render encode ${JSON.stringify(encodeArgs)}`)
  const decoder = spawn(ffmpegPath(), decodeArgs, { ...WIN_OPTS, stdio: ['ignore', 'pipe', 'pipe'] })
  const encoder = spawn(ffmpegPath(), encodeArgs, { ...WIN_OPTS, stdio: ['pipe', 'ignore', 'pipe'] })
  const decErr: string[] = []
  const encErr: string[] = []
  decoder.stderr!.on('data', (d: Buffer) => decErr.push(d.toString()))
  encoder.stderr!.on('data', (d: Buffer) => encErr.push(d.toString()))

  const cleanup = () => {
    killTree(decoder)
    killTree(encoder)
    try {
      port1.close()
    } catch {
      /* ignore */
    }
    if (!win.isDestroyed()) win.destroy()
  }

  // Anything that ends the export early (cancel, a tool dying, the renderer crashing) goes through fail(), which
  // wakes every wait below. Without it a dead encoder never drains and the export would hang.
  let failure: Error | null = null
  let finishing = false
  const onFail = new Set<(e: Error) => void>()
  const fail = (e: Error) => {
    if (failure) return
    failure = e
    for (const f of [...onFail]) f(e)
  }
  ctx.onCancel(() => {
    fail(new Error('Cancelled'))
    cleanup()
  })
  // writes to a dead encoder raise EPIPE/EOF here; unhandled it would crash the main process. The reason is
  // reported from 'close', once its stderr is complete.
  encoder.stdin!.on('error', (e) => log(`render: encoder input closed (${e.message})`))
  encoder.on('error', (e) => fail(new Error('Encoder could not start: ' + e.message)))
  decoder.on('error', (e) => fail(new Error('Decoder could not start: ' + e.message)))
  const encoderClosed = new Promise<number | null>((res) => encoder.on('close', (c) => res(c)))
  encoder.on('close', (code) => {
    if (!finishing) fail(new Error('Encoder failed: ' + (lastLines(encErr.join(''), 30) || `exited with code ${code}`)))
  })
  win.webContents.on('render-process-gone', (_e, d) => fail(new Error(`The export renderer stopped (${d.reason})`)))

  try {
    log('render: waiting for renderer ready')
    await Promise.race([sendAndWait(port1, { type: 'init', spec }, 'ready', 15000), new Promise<never>((_, rej) => onFail.add(rej))])
    log(`render: renderer ready; decode ${plan.rect.w}x${plan.rect.h}+${plan.rect.x}+${plan.rect.y} at ${plan.decW}x${plan.decH} -> ${outW}x${outH}; frames ${inFmt} in, ${outFmt} out`)
    const frameBytes = rawFrameBytes(inFmt, plan.decW, plan.decH)
    const outBytes = rawFrameBytes(outFmt, outW, outH)
    let cur = Buffer.allocUnsafe(frameBytes)
    let filled = 0
    let index = 0
    let decoderDone = false
    let decoderExit: number | null = null

    const frames: Buffer[] = []
    let wake: (() => void) | null = null
    decoder.stdout!.on('data', (chunk: Buffer) => {
      // copy each byte once, straight into the frame it belongs to
      let off = 0
      while (off < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - off)
        chunk.copy(cur, filled, off, off + n)
        filled += n
        off += n
        if (filled === frameBytes) {
          frames.push(cur)
          cur = Buffer.allocUnsafe(frameBytes)
          filled = 0
        }
      }
      if (frames.length >= 3) decoder.stdout!.pause()
      wake?.()
    })
    decoder.on('close', (code) => {
      decoderDone = true
      decoderExit = code
      wake?.()
    })
    // Keep frames in flight so copying into the renderer, rendering and the GPU readback of earlier frames overlap.
    const MAX_IN_FLIGHT = 3
    const renderer = new FramePipe(port1)
    onFail.add((e) => {
      renderer.failAll(e)
      wake?.()
    })
    const inFlight: Promise<Msg>[] = []
    let sent = 0
    const t0 = Date.now()
    let waitDecode = 0
    let waitRender = 0
    let waitEncode = 0
    const writeOne = async () => {
      const a = Date.now()
      const rendered = await inFlight.shift()!
      waitRender += Date.now() - a
      const data = rendered.data as Uint8Array
      if (data.byteLength !== outBytes) throw new Error('Renderer returned a frame of the wrong size')
      const b = Date.now()
      const ok = encoder.stdin!.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      if (!ok && !failure) {
        await new Promise<void>((r) => {
          const done = () => {
            encoder.stdin!.off('drain', done)
            onFail.delete(done)
            r()
          }
          encoder.stdin!.once('drain', done)
          onFail.add(done)
        })
      }
      if (failure) throw failure
      waitEncode += Date.now() - b
      index++
      ctx.progress(Math.min(0.98, index / totalFrames), `Rendering frame ${index}/${totalFrames}`)
    }
    try {
      while (true) {
        if (ctx.signal.aborted) throw new Error('Cancelled')
        if (failure) throw failure
        if (!frames.length) {
          if (decoderDone) break
          const a = Date.now()
          await new Promise<void>((r) => {
            wake = r
          })
          waitDecode += Date.now() - a
          wake = null
          continue
        }
        const frame = frames.shift()!
        if (frames.length < 2) decoder.stdout!.resume()
        const t = req.inSec + sent / fps
        const job = renderer.render(sent, t, new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength))
        job.catch(() => undefined) // surfaced when awaited; avoid unhandled rejections if we bail out early
        inFlight.push(job)
        sent++
        if (inFlight.length >= MAX_IN_FLIGHT) await writeOne()
      }
      while (inFlight.length) await writeOne()
    } finally {
      renderer.close()
    }
    const secs = (Date.now() - t0) / 1000
    log(`render: ${index} frames in ${secs.toFixed(1)} s (${(index / Math.max(secs, 1e-3)).toFixed(1)} fps); waited decode ${waitDecode} ms, render ${waitRender} ms, encode ${waitEncode} ms`)
    if (decoderExit !== 0 && decoderExit !== null) throw new Error('Decoder failed: ' + lastLines(decErr.join(''), 20))
    if (index === 0) throw new Error('No frames decoded in the selected range')
    finishing = true
    encoder.stdin!.end()
    const code = await encoderClosed
    if (code !== 0) throw new Error('Encoder failed: ' + lastLines(encErr.join(''), 30))
  } finally {
    cleanup()
    // the caller deletes the partial file on failure; Windows refuses while the encoder still has it open
    await Promise.race([encoderClosed, new Promise((r) => setTimeout(r, 5000))])
  }
  return { decodeArgs, encodeArgs }
}

let renderWindowUrl: { dev?: string; file: string } | null = null
export function configureRenderWindow(u: { dev?: string; file: string }) {
  renderWindowUrl = u
}

async function openRenderWindow(): Promise<BrowserWindow> {
  if (!renderWindowUrl) throw new Error('Render window not configured')
  const win = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: false,
      backgroundThrottling: false
    }
  })
  win.webContents.on('console-message', (e) => log(`render-window: ${(e as unknown as { message: string }).message}`))
  win.webContents.on('render-process-gone', (_e, d) => log(`render-window gone: ${d.reason}`))
  if (renderWindowUrl.dev) await win.loadURL(renderWindowUrl.dev)
  else await win.loadFile(renderWindowUrl.file)
  return win
}

type Msg = { type: string; [k: string]: unknown }

/** Frame requests to the export renderer, matched to replies by index so several can be in flight. */
class FramePipe {
  private pending = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private onMsg = (e: Electron.MessageEvent) => {
    const d = e.data as Msg | null
    if (!d || typeof d !== 'object') return // never crash the main process on an unexpected message
    if (d.type === 'error') {
      // the renderer handles frames in order, so an error belongs to the oldest pending frame; fail them all
      this.failAll(new Error(String(d.message)))
    } else if (d.type === 'frame') {
      const p = this.pending.get(d.index as number)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(d.index as number)
      p.resolve(d)
    }
  }

  constructor(private port: MessagePortMain) {
    port.on('message', this.onMsg)
  }

  /** Reject everything outstanding (cancelled, or a tool died) instead of waiting for replies that won't come. */
  failAll(e: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(e)
    }
    this.pending.clear()
  }

  render(index: number, t: number, data: Uint8Array): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(index)
        reject(new Error('Renderer timed out waiting for frame'))
      }, 30000)
      this.pending.set(index, { resolve, reject, timer })
      this.port.postMessage({ type: 'frame', index, t, data })
    })
  }

  close() {
    this.port.removeListener('message', this.onMsg)
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
  }
}

function sendAndWait(port: MessagePortMain, msg: Msg, expect: string, timeoutMs: number): Promise<Msg> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      port.removeListener('message', onMsg)
      reject(new Error(`Renderer timed out waiting for ${expect}`))
    }, timeoutMs)
    const onMsg = (e: Electron.MessageEvent) => {
      const d = e.data as Msg | null
      if (!d || typeof d !== 'object') return // never crash the main process on an unexpected message
      if (d.type === 'error') {
        clearTimeout(timer)
        port.removeListener('message', onMsg)
        reject(new Error(String(d.message)))
      } else if (d.type === expect) {
        clearTimeout(timer)
        port.removeListener('message', onMsg)
        resolve(d)
      }
    }
    port.on('message', onMsg)
    port.postMessage(msg)
  })
}

export async function exportSnapshot(req: SnapshotRequest): Promise<ExportResult> {
  assertBoxLimit(req)
  const src = getRecording(req.recordingId)
  const { out, manifest } = resolveOutput(req.outputDir, req.fileStem, '.png')
  assertNotSource(out, src.path)
  const srcHash = await sha256File(src.id)
  await writeFile(out, Buffer.from(req.png), { flag: 'wx' })
  try {
    const ops: Operation[] = [{ type: 'snapshot', mediaTimeSec: req.mediaTimeSec, wallClock: wall(src, req.mediaTimeSec) }]
    if (req.view.mode !== 'normal') {
      const mode = req.view.mode
      ops.push({ type: 'dewarp', mode, calibration: { ...(req.calib ?? {}) }, view: mode === 'ptz' ? req.view.ptz : mode === 'quad' ? req.view.quad : req.view.pano })
    } else if (Math.abs(req.view.normal.zoom - 1) > 1e-6 || req.view.normal.centerX !== 0.5 || req.view.normal.centerY !== 0.5) {
      ops.push({ type: 'digital_zoom', view: { ...req.view.normal } })
    }
    const red = req.redactions.filter((r) => r.enabled && r.keyframes.length)
    if (red.length || req.redactOutside) ops.push({ type: 'redaction', tracks: red, mode: req.redactOutside ? 'outside' : 'inside', outsideStyle: req.redactOutside ?? null })
    const st = await stat(out)
    const m = buildManifest({
      appVersion: app.getVersion(),
      ffmpegVersion: getFfmpegVersion(),
      encoder: null,
      createdAt: new Date(),
      osUser: osUser(),
      operatorName: getStore().get('settings').operatorName || null,
      source: src,
      sourceSha256: srcHash,
      signedVideo: getSignedResult(src.id),
      operations: ops,
      ffmpegArgs: null,
      output: { fileName: out.split(/[\\/]/).pop()!, sizeBytes: st.size, sha256: await hashPath(out), width: req.width, height: req.height, fps: null, durationSec: null },
      notes: req.notes
    })
    await writeFile(manifest, JSON.stringify(m, null, 2), { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    await rm(out, { force: true })
    await rm(manifest, { force: true })
    throw err
  }
  return { outputPath: out, manifestPath: manifest }
}
