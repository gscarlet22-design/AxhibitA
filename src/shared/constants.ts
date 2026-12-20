export const APP_NAME = 'Axhibit A'
export const APP_ID = 'axhibit'
export const MEDIA_SCHEME = 'axhibit-media'
export const MANIFEST_SCHEMA = 'axhibit.manifest/1'
export const PROJECT_SCHEMA = 'axhibit.project/1'
export const SUPPORTED_EXTENSIONS = ['.asf', '.mkv', '.mp4']
export const MAX_SCAN_DEPTH = 3

export const INTEGRITY_STATEMENT =
  'This file is a derivative of the source listed in this manifest. The source file was opened read-only and was not modified. ' +
  'Retain the original export. Verify the ACS export digital signature with AXIS File Player.'

/** Most redaction boxes drawn at once (shader array size). Exports refuse more rather than skip any. */
export const MAX_REDACTION_BOXES = 64
