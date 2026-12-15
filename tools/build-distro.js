#!/usr/bin/env node
/**
 * Medieval Dragons — NeoForge 1.21.1 Distribution Generator for HeliosLauncher
 *
 * Reads:
 *   1. NeoForge 21.1.268 installer + patched client jars from PrismLauncher libraries cache
 *   2. Mods, configs, resourcepacks, shaderpacks from the local PrismLauncher instance
 *   3. Optional mods list & per-player suggestions template
 *
 * Outputs a ready-to-host static folder (`distro-out/`) containing:
 *   - distribution.json
 *   - suggestions.json (editable per-player suggestions!)
 *   - files/... (NeoForge libs, patched jars, mods, configs, etc.)
 *
 * Upload `distro-out/` to your Oracle Cloud server (e.g. via rsync/scp into /var/www/modpack).
 */
const fs = require('fs-extra')
const path = require('path')
const crypto = require('crypto')
const AdmZip = require('adm-zip')

// ===================== CONFIGURATION =====================
const BASE_URL = process.env.DISTRO_BASE_URL || 'https://163-176-79-94.sslip.io/modpack'
const SERVER_ID = 'medieval-dragons-1.21.1'
const SERVER_NAME = 'Medieval Dragons'
const SERVER_DESC = 'Dois Reinos (Norte vs Sul), 5 Eras de Progressão, Dragões e Magia — NeoForge 1.21.1'
const SERVER_ADDRESS = '163.176.79.94:25565'
const PACK_VERSION = process.env.PACK_VERSION || '1.0.2'
const MC_VERSION = '1.21.1'
const NEOFORGE_VERSION = '21.1.268'
const NEOFORM_VERSION = '20240808.144430'

const PRISM_ROOT = path.join(process.env.APPDATA || '', 'PrismLauncher')
const PRISM_LIBS = path.join(PRISM_ROOT, 'libraries')
const INSTANCE_MC = path.join(PRISM_ROOT, 'instances', 'Medieval_Dragons_1.21.1', '.minecraft')
const OUT_DIR = path.join(__dirname, '..', 'distro-out')
const FILES_DIR = path.join(OUT_DIR, 'files')

// Filenames (or substrings, lowercase) of mods that should be OPTIONAL in the launcher UI.
// Players can toggle them ON/OFF in Settings -> Mods, or accept them via suggestions.json.
const OPTIONAL_MOD_PATTERNS = [
    // Example: 'iris', 'voxy', 'xaero', 'sound-physics'
]

// Directories inside .minecraft to sync as File modules (configs, defaultconfigs, etc.)
const SYNC_DIRS = [
    { dir: 'config', overwrite: false },
    { dir: 'defaultconfigs', overwrite: true },
    { dir: 'resourcepacks', overwrite: false },
    { dir: 'shaderpacks', overwrite: false }
]
// =========================================================

function md5File(filePath) {
    const hash = crypto.createHash('md5')
    hash.update(fs.readFileSync(filePath))
    return hash.digest('hex')
}

function encodeUrlPath(relPath) {
    return relPath.split('/').map(encodeURIComponent).join('/')
}

function stageFile(srcPath, relOutPath) {
    const destPath = path.join(FILES_DIR, relOutPath)
    fs.ensureDirSync(path.dirname(destPath))
    fs.copyFileSync(srcPath, destPath)
    const stat = fs.statSync(destPath)
    return {
        size: stat.size,
        MD5: md5File(destPath),
        url: `${BASE_URL}/files/${encodeUrlPath(relOutPath)}`
    }
}

function mavenToPath(coord) {
    // group:artifact:version[:classifier][@ext]
    let ext = 'jar'
    let main = coord
    if (main.includes('@')) {
        [main, ext] = main.split('@')
    }
    const parts = main.split(':')
    const [group, artifact, version, classifier] = parts
    const groupPath = group.replace(/\./g, '/')
    const fileName = classifier ? `${artifact}-${version}-${classifier}.${ext}` : `${artifact}-${version}.${ext}`
    return `${groupPath}/${artifact}/${version}/${fileName}`
}

function walkFiles(dirPath, baseRel = '') {
    let results = []
    if (!fs.existsSync(dirPath)) return results
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name)
        const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
            results = results.concat(walkFiles(full, rel))
        } else if (entry.isFile()) {
            results.push({ full, rel })
        }
    }
    return results
}

function main() {
    console.log('=== Medieval Dragons Distribution Builder ===')
    console.log('Instance:', INSTANCE_MC)
    console.log('Output:  ', OUT_DIR)
    console.log('Base URL:', BASE_URL)

    if (!fs.existsSync(INSTANCE_MC)) {
        console.error('ERROR: PrismLauncher instance not found at:', INSTANCE_MC)
        process.exit(1)
    }

    fs.ensureDirSync(FILES_DIR)

    // 1. Extract NeoForge version.json from installer jar
    const installerJar = path.join(PRISM_LIBS, 'net', 'neoforged', 'neoforge', NEOFORGE_VERSION, `neoforge-${NEOFORGE_VERSION}-installer.jar`)
    if (!fs.existsSync(installerJar)) {
        console.error('ERROR: NeoForge installer jar not found at:', installerJar)
        process.exit(1)
    }
    const zip = new AdmZip(installerJar)
    const versionJsonRaw = zip.readAsText('version.json')
    const versionJson = JSON.parse(versionJsonRaw)

    const versionJsonRel = `neoforge/${NEOFORGE_VERSION}/version.json`
    const versionJsonDest = path.join(FILES_DIR, versionJsonRel)
    fs.ensureDirSync(path.dirname(versionJsonDest))
    fs.writeFileSync(versionJsonDest, JSON.stringify(versionJson, null, 2), 'utf8')
    const versionJsonArtifact = {
        size: fs.statSync(versionJsonDest).size,
        MD5: md5File(versionJsonDest),
        url: `${BASE_URL}/files/${encodeUrlPath(versionJsonRel)}`
    }

    // 2. Build NeoForge subModules (VersionManifest + libraries + patched client jars)
    const neoforgeSubModules = [
        {
            id: `${MC_VERSION}-neoforge-${NEOFORGE_VERSION}`,
            name: `NeoForge ${NEOFORGE_VERSION} (version.json)`,
            type: 'VersionManifest',
            artifact: versionJsonArtifact
        }
    ]

    // Add all libraries declared in NeoForge version.json
    const seenLibIds = new Set()
    for (const lib of versionJson.libraries || []) {
        const artifact = lib.downloads && lib.downloads.artifact
        if (!artifact || !artifact.path) continue
        if (seenLibIds.has(lib.name)) continue
        seenLibIds.add(lib.name)

        const localLib = path.join(PRISM_LIBS, artifact.path)
        let modArtifact
        if (artifact.url && artifact.url.startsWith('http')) {
            // Download directly from NeoForge / Mojang maven when possible (saves Oracle bandwidth!)
            modArtifact = {
                size: artifact.size,
                url: artifact.url,
                path: artifact.path
            }
            if (fs.existsSync(localLib)) {
                modArtifact.MD5 = md5File(localLib)
            }
        } else if (fs.existsSync(localLib)) {
            const staged = stageFile(localLib, `libraries/${artifact.path}`)
            modArtifact = { ...staged, path: artifact.path }
        } else {
            console.warn('WARN: Missing library locally and no remote URL:', lib.name)
            continue
        }

        // BootstrapLauncher module-path jars should stay on -p, not duplicated on -cp,
        // while regular NeoForge libs stay on classpath.
        neoforgeSubModules.push({
            id: lib.name,
            name: lib.name,
            type: 'Library',
            classpath: true,
            artifact: modArtifact
        })
    }

    // Add pre-patched client jars + neoforge-client.jar (NOT on classpath; loaded by BootstrapLauncher)
    const extraPatchedJars = [
        {
            id: `net.neoforged:neoforge:${NEOFORGE_VERSION}:client`,
            rel: `net/neoforged/neoforge/${NEOFORGE_VERSION}/neoforge-${NEOFORGE_VERSION}-client.jar`
        },
        {
            id: `net.minecraft:client:${MC_VERSION}-${NEOFORM_VERSION}:srg`,
            rel: `net/minecraft/client/${MC_VERSION}-${NEOFORM_VERSION}/client-${MC_VERSION}-${NEOFORM_VERSION}-srg.jar`
        },
        {
            id: `net.minecraft:client:${MC_VERSION}-${NEOFORM_VERSION}:extra`,
            rel: `net/minecraft/client/${MC_VERSION}-${NEOFORM_VERSION}/client-${MC_VERSION}-${NEOFORM_VERSION}-extra.jar`
        },
        {
            id: `net.minecraft:client:${MC_VERSION}-${NEOFORM_VERSION}:slim`,
            rel: `net/minecraft/client/${MC_VERSION}-${NEOFORM_VERSION}/client-${MC_VERSION}-${NEOFORM_VERSION}-slim.jar`
        }
    ]

    for (const pj of extraPatchedJars) {
        const src = path.join(PRISM_LIBS, pj.rel)
        if (!fs.existsSync(src)) {
            console.warn('WARN: Patched jar not found in Prism cache:', src)
            continue
        }
        const staged = stageFile(src, `libraries/${pj.rel}`)
        neoforgeSubModules.push({
            id: pj.id,
            name: path.basename(pj.rel),
            type: 'Library',
            classpath: false,
            artifact: { ...staged, path: pj.rel }
        })
    }

    // Top-level NeoForge ForgeHosted module (universal jar, classpath: false for NeoForge 1.21+)
    const universalRel = `net/neoforged/neoforge/${NEOFORGE_VERSION}/neoforge-${NEOFORGE_VERSION}-universal.jar`
    const universalSrc = path.join(PRISM_LIBS, universalRel)
    const universalStaged = stageFile(universalSrc, `libraries/${universalRel}`)

    const modules = [
        {
            id: `net.neoforged:neoforge:${NEOFORGE_VERSION}:universal`,
            name: `NeoForge ${NEOFORGE_VERSION}`,
            type: 'ForgeHosted',
            classpath: false,
            artifact: { ...universalStaged, path: universalRel },
            subModules: neoforgeSubModules
        }
    ]

    // 3. Add all mods from .minecraft/mods/*.jar (clean staged mods dir first so removed mods aren't left behind)
    fs.emptyDirSync(path.join(FILES_DIR, 'mods'))
    const modsDir = path.join(INSTANCE_MC, 'mods')
    const modJars = fs.readdirSync(modsDir).filter(f => f.toLowerCase().endsWith('.jar')).sort()
    console.log(`Staging ${modJars.length} mods...`)

    for (const jarName of modJars) {
        const src = path.join(modsDir, jarName)
        const baseName = jarName.replace(/\.jar$/i, '')
        const safeId = baseName.replace(/[^a-zA-Z0-9._-]/g, '_')
        const staged = stageFile(src, `mods/${jarName}`)
        const isOptional = OPTIONAL_MOD_PATTERNS.some(p => jarName.toLowerCase().includes(p.toLowerCase()))

        const modEntry = {
            id: `medievaldragons.mods:${safeId}:1.0.0`,
            name: baseName,
            type: 'ForgeMod',
            artifact: {
                ...staged,
                path: `mods/${jarName}`
            }
        }
        if (isOptional) {
            modEntry.required = { value: false, def: true }
        }
        modules.push(modEntry)
    }

    // 4. Add config / defaultconfigs / resourcepacks / shaderpacks as File modules
    let fileCount = 0
    for (const syncDef of SYNC_DIRS) {
        const fullDir = path.join(INSTANCE_MC, syncDef.dir)
        const files = walkFiles(fullDir)
        for (const f of files) {
            const relGamePath = `${syncDef.dir}/${f.rel}`
            const staged = stageFile(f.full, `overrides/${relGamePath}`)
            const safeFileId = relGamePath.replace(/[^a-zA-Z0-9._-]/g, '_')
            modules.push({
                id: `medievaldragons.files:${safeFileId}`,
                name: path.basename(f.rel),
                type: 'File',
                artifact: {
                    ...staged,
                    path: relGamePath
                },
                required: { value: true }
            })
            fileCount++
        }
    }
    // Include servers.dat so Medieval Dragons is pre-configured in Multiplayer
    const serversDat = path.join(INSTANCE_MC, 'servers.dat')
    if (fs.existsSync(serversDat)) {
        const staged = stageFile(serversDat, 'overrides/servers.dat')
        modules.push({
            id: 'medievaldragons.files:servers.dat',
            name: 'servers.dat',
            type: 'File',
            artifact: { ...staged, path: 'servers.dat' },
            required: { value: true }
        })
        fileCount++
    }

    // Extract resourcePacks order from Prism options.txt into config/default-resourcepacks.json
    const prismOptsPath = path.join(INSTANCE_MC, 'options.txt')
    if (fs.existsSync(prismOptsPath)) {
        const optsLines = fs.readFileSync(prismOptsPath, 'utf8').split(/\r?\n/)
        const rpLine = optsLines.find(l => l.startsWith('resourcePacks:'))
        const incompatLine = optsLines.find(l => l.startsWith('incompatibleResourcePacks:'))
        if (rpLine) {
            const rpJsonRel = 'overrides/config/default-resourcepacks.json'
            const rpJsonDest = path.join(FILES_DIR, rpJsonRel)
            fs.ensureDirSync(path.dirname(rpJsonDest))
            const rpPayload = {
                resourcePacks: rpLine.substring('resourcePacks:'.length).trim(),
                incompatibleResourcePacks: incompatLine ? incompatLine.substring('incompatibleResourcePacks:'.length).trim() : '[]'
            }
            fs.writeFileSync(rpJsonDest, JSON.stringify(rpPayload, null, 2), 'utf8')
            modules.push({
                id: 'medievaldragons.files:config_default-resourcepacks.json',
                name: 'default-resourcepacks.json',
                type: 'File',
                artifact: {
                    size: fs.statSync(rpJsonDest).size,
                    MD5: md5File(rpJsonDest),
                    url: `${BASE_URL}/files/${encodeUrlPath(rpJsonRel)}`,
                    path: 'config/default-resourcepacks.json'
                },
                required: { value: true }
            })
            fileCount++
        }
    }

    // Write a mandatory version marker file inside config/ so updates are immediately verifiable
    const versionMarkerRel = 'overrides/config/medieval-dragons-version.txt'
    const versionMarkerDest = path.join(FILES_DIR, versionMarkerRel)
    fs.ensureDirSync(path.dirname(versionMarkerDest))
    fs.writeFileSync(versionMarkerDest, `Medieval Dragons Modpack v${PACK_VERSION}\nBuilt: ${new Date().toISOString()}\n`, 'utf8')
    modules.push({
        id: 'medievaldragons.files:config_medieval-dragons-version.txt',
        name: 'medieval-dragons-version.txt',
        type: 'File',
        artifact: {
            size: fs.statSync(versionMarkerDest).size,
            MD5: md5File(versionMarkerDest),
            url: `${BASE_URL}/files/${encodeUrlPath(versionMarkerRel)}`,
            path: 'config/medieval-dragons-version.txt'
        },
        required: { value: true }
    })
    fileCount++

    console.log(`Staged ${fileCount} override files (configs/resourcepacks/shaderpacks/servers.dat).`)

    // 5. Stage modpack icon & write distribution.json
    let serverIconUrl = ''
    const localIcon = path.join(__dirname, '..', 'app', 'assets', 'images', 'modpack-icon.png')
    if (fs.existsSync(localIcon)) {
        const iconStaged = stageFile(localIcon, 'icon.png')
        serverIconUrl = iconStaged.url
    }

    const distribution = {
        version: PACK_VERSION,
        rss: `${BASE_URL}/news.xml`,
        servers: [
            {
                id: SERVER_ID,
                name: SERVER_NAME,
                description: SERVER_DESC,
                icon: serverIconUrl,
                version: PACK_VERSION,
                address: SERVER_ADDRESS,
                minecraftVersion: MC_VERSION,
                autoconnect: false,
                mainServer: true,
                javaOptions: {
                    supported: '>=21.0.0',
                    suggestedMajor: 21,
                    ram: {
                        recommended: 6144,
                        minimum: 4096
                    }
                },
                modules
            }
        ]
    }

    const distroPath = path.join(OUT_DIR, 'distribution.json')
    fs.writeFileSync(distroPath, JSON.stringify(distribution, null, 2), 'utf8')
    console.log('Generated:', distroPath)

    // 6. Generate starter suggestions.json if it doesn't exist yet
    const suggestionsPath = path.join(OUT_DIR, 'suggestions.json')
    if (!fs.existsSync(suggestionsPath)) {
        const starterSuggestions = {
            players: {
                '*': [
                    {
                        id: 'welcome-tip-v1',
                        title: 'Bem-vindo ao Medieval Dragons!',
                        description: 'Este painel mostrará sugestões personalizadas de mods, shaders ou configs feitas sob medida para o seu PC.',
                        actions: []
                    }
                ]
            }
        }
        fs.writeFileSync(suggestionsPath, JSON.stringify(starterSuggestions, null, 2), 'utf8')
        console.log('Generated starter:', suggestionsPath)
    }

    console.log('Done! Total modules:', modules.length)
}

main()
