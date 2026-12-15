/**
 * SuggestionsManager
 *
 * Fetches per-player modification suggestions from the Oracle host (suggestions.json)
 * and lets each player accept or dismiss them individually.
 *
 * Supported action types in a suggestion:
 *  - { type: "enableMod", modId: "<versionless-maven-id-or-substring>" }
 *  - { type: "disableMod", modId: "<versionless-maven-id-or-substring>" }
 *  - { type: "downloadFile", url: "http://...", target: "config/voxy.json" }
 *  - { type: "deleteFile", target: "mods/something.jar" }
 */
const fs = require('fs-extra')
const path = require('path')
const os = require('os')
const { spawn } = require('child_process')
const { pipeline } = require('stream/promises')
const got = require('got')
const { LoggerUtil } = require('helios-core')
const ConfigManager = require('./configmanager')
const DistroManager = require('./distromanager')

const logger = LoggerUtil.getLogger('SuggestionsManager')

function getBaseUrl() {
    const distroUrl = DistroManager.REMOTE_DISTRO_URL
    return distroUrl.substring(0, distroUrl.lastIndexOf('/') + 1)
}

function getSuggestionsUrl() {
    return `${getBaseUrl()}suggestions.json`
}

function resolveActionUrl(url) {
    if (!url) return ''
    if (/^https?:\/\//i.test(url)) return url
    return `${getBaseUrl()}${url.replace(/^\/+/, '')}`
}

function getStatePath() {
    return path.join(ConfigManager.getLauncherDirectory(), 'suggestions-state.json')
}

function loadState() {
    const p = getStatePath()
    if (fs.existsSync(p)) {
        try {
            return JSON.parse(fs.readFileSync(p, 'utf8'))
        } catch (_err) {
            return { accepted: [], dismissed: [] }
        }
    }
    return { accepted: [], dismissed: [] }
}

function saveState(state) {
    fs.writeFileSync(getStatePath(), JSON.stringify(state, null, 2), 'utf8')
}

function resolveSafeGamePath(serverId, relativeTarget) {
    const gameDir = path.resolve(ConfigManager.getInstanceDirectory(), serverId)
    const fullPath = path.resolve(gameDir, relativeTarget)
    if (!fullPath.startsWith(gameDir + path.sep) && fullPath !== gameDir) {
        throw new Error(`Unsafe target path outside gameDir: ${relativeTarget}`)
    }
    return fullPath
}

/**
 * Fetch pending suggestions for the given player nickname.
 * Matches both exact player name (case-insensitive) and wildcard "*".
 *
 * @param {string} playerName
 * @returns {Promise<Array<Object>>}
 */
exports.fetchPendingSuggestions = async function (playerName) {
    if (!playerName) return []
    const url = getSuggestionsUrl()
    try {
        const res = await got(url, { timeout: 6000, responseType: 'json' })
        const data = res.body || {}
        const players = data.players || {}
        const state = loadState()
        const handled = new Set([...(state.accepted || []), ...(state.dismissed || [])])

        const lowerNick = playerName.trim().toLowerCase()
        const matched = []

        if (Array.isArray(players['*'])) {
            for (const s of players['*']) {
                matched.push({ ...s, personal: false })
            }
        }

        for (const [key, list] of Object.entries(players)) {
            if (key !== '*' && key.trim().toLowerCase() === lowerNick && Array.isArray(list)) {
                for (const s of list) {
                    matched.push({ ...s, personal: true })
                }
            }
        }

        return matched.filter(s => s && s.id && !handled.has(s.id))
    } catch (err) {
        logger.debug(`Could not load suggestions from ${url}: ${err.message}`)
        return []
    }
}

function streamDownloadFile(url, destPath, onProgress) {
    return new Promise((resolve, reject) => {
        const dlStream = got.stream(url)
        const fileWriter = fs.createWriteStream(destPath)
        let lastPct = -1

        dlStream.on('downloadProgress', ({ percent, transferred, total }) => {
            const pct = Math.floor((percent || 0) * 100)
            if (pct !== lastPct) {
                lastPct = pct
                if (typeof onProgress === 'function') {
                    const mb = (transferred / 1048576).toFixed(0)
                    const totalMb = total ? (total / 1048576).toFixed(0) : '?'
                    onProgress(`Baixando ${pct}% (${mb}/${totalMb} MB)...`)
                }
            }
        })

        dlStream.on('error', (err) => {
            fileWriter.destroy()
            reject(err)
        })
        fileWriter.on('error', reject)
        fileWriter.on('finish', resolve)
        dlStream.pipe(fileWriter)
    })
}

function extractArchiveToDir(zipPath, destDir) {
    return new Promise((resolve, reject) => {
        fs.ensureDirSync(destDir)
        const proc = spawn('tar', ['-xf', zipPath, '-C', destDir], { windowsHide: true })
        let stderr = ''
        proc.stderr.on('data', d => { stderr += d.toString() })
        proc.on('error', reject)
        proc.on('close', (code) => {
            if (code === 0) resolve()
            else reject(new Error(`tar exited with code ${code}: ${stderr}`))
        })
    })
}

/**
 * Apply all actions of a suggestion and mark it as accepted.
 *
 * @param {Object} suggestion
 * @param {string} serverId
 * @param {Function} [onProgress] Optional progress callback receiving a status string.
 */
exports.acceptSuggestion = async function (suggestion, serverId, onProgress) {
    const actions = Array.isArray(suggestion.actions) ? suggestion.actions : []
    const modCfg = ConfigManager.getModConfiguration(serverId)

    for (const action of actions) {
        if (action.type === 'enableMod' || action.type === 'disableMod') {
            if (modCfg && modCfg.mods) {
                const enable = action.type === 'enableMod'
                const needle = (action.modId || '').toLowerCase()
                for (const key of Object.keys(modCfg.mods)) {
                    if (key.toLowerCase() === needle || key.toLowerCase().includes(needle)) {
                        if (typeof modCfg.mods[key] === 'boolean') {
                            modCfg.mods[key] = enable
                        } else if (typeof modCfg.mods[key] === 'object' && modCfg.mods[key] != null) {
                            modCfg.mods[key].value = enable
                        }
                    }
                }
                ConfigManager.setModConfiguration(serverId, modCfg)
                ConfigManager.save()
            }
        } else if (action.type === 'downloadFile') {
            const dest = resolveSafeGamePath(serverId, action.target)
            await fs.ensureDir(path.dirname(dest))
            await streamDownloadFile(resolveActionUrl(action.url), dest, onProgress)
            logger.info(`Suggestion [${suggestion.id}] downloaded ${action.url} -> ${dest}`)
        } else if (action.type === 'downloadAndExtractZip') {
            const destDir = resolveSafeGamePath(serverId, action.targetDir || '.')
            const tmpZip = path.join(os.tmpdir(), `md-opt-${Date.now()}.zip`)
            try {
                await streamDownloadFile(resolveActionUrl(action.url), tmpZip, onProgress)
                if (typeof onProgress === 'function') onProgress('Extraindo arquivos...')
                await extractArchiveToDir(tmpZip, destDir)
                logger.info(`Suggestion [${suggestion.id}] extracted ${action.url} -> ${destDir}`)
            } finally {
                await fs.remove(tmpZip).catch(() => {})
            }
        } else if (action.type === 'removeMod') {
            // Block mod pattern so ProcessBuilder won't re-copy it, and delete matching jars in mods/
            const pattern = (action.modPattern || action.modId || '').trim().toLowerCase()
            if (pattern) {
                const blockedFile = resolveSafeGamePath(serverId, '.helios-player-blocked-mods.json')
                let blocked = []
                if (await fs.pathExists(blockedFile)) {
                    try { blocked = JSON.parse(await fs.readFile(blockedFile, 'utf8')) } catch (_e) { blocked = [] }
                }
                if (!blocked.includes(pattern)) {
                    blocked.push(pattern)
                    await fs.writeFile(blockedFile, JSON.stringify(blocked, null, 2), 'utf8')
                }
                const modsDir = resolveSafeGamePath(serverId, 'mods')
                if (await fs.pathExists(modsDir)) {
                    for (const f of await fs.readdir(modsDir)) {
                        if (f.toLowerCase().endsWith('.jar') && f.toLowerCase().includes(pattern)) {
                            await fs.remove(path.join(modsDir, f))
                            logger.info(`Suggestion [${suggestion.id}] removed mod: ${f}`)
                        }
                    }
                }
            }
        } else if (action.type === 'addMod') {
            // Download an extra/patched mod jar into mods/ (unmanaged so syncNeoForgeMods keeps it)
            const fileName = action.fileName || path.basename(new URL(resolveActionUrl(action.url)).pathname)
            const dest = resolveSafeGamePath(serverId, path.join('mods', fileName))
            await fs.ensureDir(path.dirname(dest))
            await streamDownloadFile(resolveActionUrl(action.url), dest, onProgress)
            logger.info(`Suggestion [${suggestion.id}] added mod: ${fileName}`)
        } else if (action.type === 'replaceMod') {
            // Block old mod + download patched replacement jar
            const pattern = (action.modPattern || action.modId || '').trim().toLowerCase()
            if (pattern) {
                const blockedFile = resolveSafeGamePath(serverId, '.helios-player-blocked-mods.json')
                let blocked = []
                if (await fs.pathExists(blockedFile)) {
                    try { blocked = JSON.parse(await fs.readFile(blockedFile, 'utf8')) } catch (_e) { blocked = [] }
                }
                if (!blocked.includes(pattern)) {
                    blocked.push(pattern)
                    await fs.writeFile(blockedFile, JSON.stringify(blocked, null, 2), 'utf8')
                }
                const modsDir = resolveSafeGamePath(serverId, 'mods')
                if (await fs.pathExists(modsDir)) {
                    for (const f of await fs.readdir(modsDir)) {
                        if (f.toLowerCase().endsWith('.jar') && f.toLowerCase().includes(pattern)) {
                            await fs.remove(path.join(modsDir, f))
                        }
                    }
                }
            }
            const fileName = action.fileName || path.basename(new URL(resolveActionUrl(action.url)).pathname)
            const dest = resolveSafeGamePath(serverId, path.join('mods', fileName))
            await fs.ensureDir(path.dirname(dest))
            await streamDownloadFile(resolveActionUrl(action.url), dest, onProgress)
            logger.info(`Suggestion [${suggestion.id}] replaced mod (${pattern}) with ${fileName}`)
        } else if (action.type === 'patchOptionsTxt') {
            // Patch specific key:value lines in options.txt without overwriting keybinds/audio
            const optsPath = resolveSafeGamePath(serverId, 'options.txt')
            const updates = action.options || {}
            let lines = []
            if (await fs.pathExists(optsPath)) {
                lines = (await fs.readFile(optsPath, 'utf8')).split(/\r?\n/)
            }
            const handledKeys = new Set()
            lines = lines.map(line => {
                const idx = line.indexOf(':')
                if (idx > 0) {
                    const key = line.substring(0, idx)
                    if (Object.prototype.hasOwnProperty.call(updates, key)) {
                        handledKeys.add(key)
                        return `${key}:${updates[key]}`
                    }
                }
                return line
            })
            for (const [key, val] of Object.entries(updates)) {
                if (!handledKeys.has(key)) {
                    lines.push(`${key}:${val}`)
                }
            }
            await fs.writeFile(optsPath, lines.join('\n'), 'utf8')
            logger.info(`Suggestion [${suggestion.id}] patched options.txt keys: ${Object.keys(updates).join(', ')}`)
        } else if (action.type === 'deleteFile') {
            const dest = resolveSafeGamePath(serverId, action.target)
            if (await fs.pathExists(dest)) {
                await fs.remove(dest)
                logger.info(`Suggestion [${suggestion.id}] deleted ${dest}`)
            }
        }
    }

    const state = loadState()
    if (!state.accepted.includes(suggestion.id)) {
        state.accepted.push(suggestion.id)
    }
    saveState(state)
    logger.info(`Accepted suggestion: ${suggestion.id}`)
}

/**
 * Download and extract an optional zip directly into a server instance subfolder,
 * reporting percentage (0-100) and status text to callbacks.
 */
exports.installOptionalZip = async function (relativeOrFullUrl, serverId, targetDir, onProgress) {
    const destDir = resolveSafeGamePath(serverId, targetDir || '.')
    const tmpZip = path.join(os.tmpdir(), `md-opt-${Date.now()}.zip`)
    const fullUrl = resolveActionUrl(relativeOrFullUrl)
    try {
        await new Promise((resolve, reject) => {
            const dlStream = got.stream(fullUrl)
            const fileWriter = fs.createWriteStream(tmpZip)
            let lastPct = -1

            dlStream.on('downloadProgress', ({ percent, transferred, total }) => {
                const pct = Math.floor((percent || 0) * 100)
                if (pct !== lastPct) {
                    lastPct = pct
                    if (typeof onProgress === 'function') {
                        const mb = (transferred / 1048576).toFixed(0)
                        const totalMb = total ? (total / 1048576).toFixed(0) : '?'
                        onProgress(pct, `Baixando LODs do Voxy (${mb}/${totalMb} MB)...`)
                    }
                }
            })
            dlStream.on('error', (err) => { fileWriter.destroy(); reject(err) })
            fileWriter.on('error', reject)
            fileWriter.on('finish', resolve)
            dlStream.pipe(fileWriter)
        })
        if (typeof onProgress === 'function') onProgress(100, 'Extraindo LODs do Voxy...')
        await extractArchiveToDir(tmpZip, destDir)
        logger.info(`Installed optional zip ${fullUrl} -> ${destDir}`)
    } finally {
        await fs.remove(tmpZip).catch(() => {})
    }
}

/**
 * Mark a suggestion ID as accepted without re-running it.
 */
exports.markAccepted = function (suggestionId) {
    const state = loadState()
    if (!state.accepted.includes(suggestionId)) {
        state.accepted.push(suggestionId)
        saveState(state)
    }
}

/**
 * Dismiss a suggestion so it won't prompt again.
 *
 * @param {string} suggestionId
 */
exports.dismissSuggestion = function (suggestionId) {
    const state = loadState()
    if (!state.dismissed.includes(suggestionId)) {
        state.dismissed.push(suggestionId)
    }
    saveState(state)
    logger.info(`Dismissed suggestion: ${suggestionId}`)
}
