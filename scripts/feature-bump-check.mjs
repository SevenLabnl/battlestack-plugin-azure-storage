// Fails when the feature's output changed but its `version` did not: `battlestack pull`
// version-gates on it, so existing projects would never receive the change.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const FEATURE_FILE = 'src/features/azure-storage.ts'
const OUTPUT_PATHS = ['templates', FEATURE_FILE]

const base = process.env.BUMP_CHECK_BASE
if (!base) {
    console.log('bump check: no base ref (not a pull request), nothing to compare')
    process.exit(0)
}
if (process.env.SKIP_BUMP_CHECK === '1') {
    console.log('bump check: skipped by the skip-bump-check label')
    process.exit(0)
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const versionOf = (source) => source.match(/^\s{4}version:\s*'([^']+)'/m)?.[1]

const changed = git('diff', '--name-only', `${base}...HEAD`, '--', ...OUTPUT_PATHS).trim()
if (!changed) {
    console.log('bump check: no feature output changed')
    process.exit(0)
}

const before = versionOf(git('show', `${base}:${FEATURE_FILE}`))
const after = versionOf(readFileSync(FEATURE_FILE, 'utf8'))
if (!after) {
    console.error(`bump check: could not find the feature version in ${FEATURE_FILE}`)
    process.exit(1)
}
if (before === after) {
    console.error(`bump check: these files changed but the feature version is still ${after}:\n${changed}\n`)
    console.error(`Bump \`version\` in ${FEATURE_FILE}, or add the skip-bump-check label if the emitted output is unchanged.`)
    process.exit(1)
}
console.log(`bump check: feature version ${before} -> ${after}`)
