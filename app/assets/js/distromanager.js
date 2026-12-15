const { DistributionAPI } = require('helios-core/common')

const ConfigManager = require('./configmanager')

// Medieval Dragons Oracle Cloud distribution server (override with DISTRO_URL env var for local testing)
exports.REMOTE_DISTRO_URL = process.env.DISTRO_URL || 'http://163.176.79.94:8080/distribution.json'

const api = new DistributionAPI(
    ConfigManager.getLauncherDirectory(),
    null, // Injected forcefully by the preloader.
    null, // Injected forcefully by the preloader.
    exports.REMOTE_DISTRO_URL,
    false
)

exports.DistroAPI = api