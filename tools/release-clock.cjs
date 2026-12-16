// GitHub timestamps have second precision. Keep each component within
// Windows' 16-bit version fields and preserve chronological SemVer ordering.
function updateVersionForDate(publishedAt) {
  const time = new Date(publishedAt)
  if (
    !Number.isFinite(time.getTime()) ||
    time.getUTCMilliseconds() !== 0 ||
    time.toISOString().replace('.000Z', 'Z') !== publishedAt
  ) {
    throw new Error('Expected a UTC GitHub release publication timestamp')
  }
  const year = time.getUTCFullYear()
  const day = 1 + Math.floor((time.getTime() - Date.UTC(year, 0, 1)) / 86_400_000)
  return [
    year,
    day * 100 + time.getUTCHours(),
    time.getUTCMinutes() * 100 + time.getUTCSeconds(),
  ].join('.')
}
module.exports = { updateVersionForDate }

if (require.main === module) {
  const { execFileSync } = require('node:child_process')
  const { appendFileSync } = require('node:fs')
  const tag = process.argv[2]
  const { version } = require('../packages/i18n/src/product-version.json')
  if (tag !== 'v' + version) throw new Error('Release tag does not match the product version')
  const release = JSON.parse(
    execFileSync('gh', ['release', 'view', tag, '--json', 'isDraft,publishedAt'], {
      encoding: 'utf8',
    }),
  )
  if (release.isDraft) throw new Error('A release must be published before building its installer')
  const date = release.publishedAt
  const internal = updateVersionForDate(date)
  appendFileSync(
    process.env.GITHUB_ENV,
    `TANDEM_RELEASE_DATE=${date}\nTANDEM_UPDATE_VERSION=${internal}\n`,
  )
}
