/** The plugin's own version, sent as `clientVersion` in `hello`. Keep in step with package.json and plugin.json. */
export const CLIENT_VERSION = '0.1.0'

/** Names this harness in `hello` and scopes `--harness cowork` bindings. The server never branches on it. */
export const HARNESS_KIND = 'cowork'

/** How the plugin names its harness to the user and in the connection's label. */
export const HARNESS_NAME = 'Claude Cowork'
