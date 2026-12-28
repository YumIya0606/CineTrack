/** Languages offered for subtitles. English is the default everywhere. */
export const SUB_LANGUAGES: { code: string; label: string }[] = [
  { code: 'en', label: 'English' },
  // OpenSubtitles carries Sinhala under "si" (verified against
  // /api/v1/infos/languages: {"language_code":"si","language_name":"Sinhalese"}),
  // and the Sinhala fan-sub sites name it in the file name, which is what
  // main/subtitles/local.ts reads for imported files.
  { code: 'si', label: 'Sinhala' },
  { code: 'es', label: 'Spanish' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'it', label: 'Italian' },
  { code: 'ta', label: 'Tamil' },
  { code: 'te', label: 'Telugu' },
  { code: 'ar', label: 'Arabic' },
  { code: 'ru', label: 'Russian' },
  { code: 'nl', label: 'Dutch' },
  { code: 'pl', label: 'Polish' },
  { code: 'tr', label: 'Turkish' }
]

export const DEFAULT_SUB_LANGUAGE = 'en'