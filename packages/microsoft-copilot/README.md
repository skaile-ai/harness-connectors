# Skaile for Microsoft 365 Copilot Chat

Open the **Skaile** agent in Microsoft 365 Copilot Chat with your work or school account.
Sign in to Skaile when prompted. Start with **Find my linked agents**. You can ask those agents
questions or send them messages. Skaile runs each call as your assistant in the configured
organization and applies its usual access and approval rules. Your Microsoft 365 admin makes the
agent available before you can open it in the Copilot app on Windows.

For an approval, open your Skaile Home chat and decide the card there. Then ask Copilot to check
the operation again. Replies that arrive after an action returns pending appear in Skaile Home.

## Set up a pilot

This package targets Microsoft 365 Copilot Chat and one Skaile organization per ZIP. Use a test
Microsoft 365 tenant with access to [declarative agents with actions][ms-build] and a Skaile pilot
deployment with a publicly reachable HTTPS MCP endpoint. Have a Skaile user with at least one peer
linked to that organization's assistant. Ask the Skaile admin to enable **Connect AI tools to your
assistant (pilot)** (`mcpAccess`) for the pilot organization.

### Register the OAuth client

1. In the pilot deployment's Keycloak realm, import a copy of
   [`keycloak-client.json`](keycloak-client.json). Replace the example MCP audience in the mapper
   with the deployment's `SKAILE_MCP_AUDIENCE`, typically `<API origin><API prefix>/mcp`. The
   audience is shared by the org endpoints on that deployment, so leave `/o/<orgSlug>` out of it.
   Keep the exact Microsoft redirect URI from the template and PKCE enabled. Copy the generated
   client secret from Keycloak's **Credentials** tab directly into the Microsoft registration in
   the next step.
2. Set `SKAILE_MCP_ENABLED=true` and `KEYCLOAK_MCP_CLIENT_ID=skaile-mcp-copilot` on that Skaile
   deployment. Skaile accepts one MCP OAuth client per deployment, so use a separate pilot deployment
   if an existing one already serves other MCP clients. Authentication must be enabled.
3. In the [Teams Developer Portal][ms-portal], create or open the app and copy its app ID. Under
   **Tools → OAuth client registration**, create a registration using [Microsoft's OAuth setup][ms-auth].
   Use the settings below and copy the saved **OAuth client registration ID**.

| Registration setting           | Value                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------- |
| Base URL                       | The exact Skaile MCP endpoint, `https://<API host><API prefix>/mcp/o/<orgSlug>` |
| Restrict usage by organization | My organization only                                                            |
| Restrict usage by app          | Any Teams app, required for MCP in Copilot Chat                                 |
| Client ID                      | `skaile-mcp-copilot`                                                            |
| Client secret                  | The secret from the pilot Keycloak client                                       |
| Authorization endpoint         | The Keycloak realm's `authorization_endpoint`                                   |
| Token and refresh endpoints    | The Keycloak realm's `token_endpoint` for both                                  |
| Scope                          | `openid profile email`                                                          |
| Enable PKCE                    | On                                                                              |

Find the OAuth endpoints at `<Keycloak URL>/realms/<realm>/.well-known/openid-configuration`.
The app package contains the Microsoft registration ID only. The client secret stays in Keycloak
and Microsoft's OAuth vault.

### Build and upload the ZIP

From the repository root with Node 22 or later, substitute your pilot values in this command.

```sh
npm ci
npm run package -w packages/microsoft-copilot -- --app-id YOUR_APP_ID --mcp-url https://api.example.test/mcp/o/pilot --oauth-reference-id YOUR_OAUTH_REGISTRATION_ID
```

The command writes `packages/microsoft-copilot/dist/skaile-copilot.zip`. In Teams, go to
**Apps → Manage your apps → Upload an app → Upload a custom app**, or have the Microsoft 365
admin upload the ZIP to the Agent Registry and assign it to the pilot group. [Sideloading][ms-sideload]
depends on the tenant's custom app policy. [Agent Registry upload][ms-registry]

### Verify the pilot in Copilot

1. Open the **Skaile** agent in Copilot Chat with a pilot user. Select **Find my linked agents**.
   Complete OAuth sign-in and verify the peer list matches that user's Skaile assistant.
2. Ask a linked test agent a question with a known answer. Confirm the reply is attributed to the
   test agent. If the operation returns pending, locate the eventual reply in Skaile Home.
3. Send a distinct message to the test agent. If Skaile asks for approval, decide the card in
   Skaile Home and ask Copilot to check the operation. Verify a declined card leaves the message
   undelivered and an approved card delivers it once.
4. Start a new Copilot chat with the agent and verify the user's saved connection works. Confirm a
   user outside the Skaile organization cannot list its peers.

The ZIP uses a [declarative agent and MCP action][ms-build] with a [pinned tool catalog][ms-pinned].
Copilot calls Skaile's existing remote MCP endpoint over HTTPS. The same Skaile endpoint controls
membership, tool permissions and approvals.

[ms-build]: https://learn.microsoft.com/en-us/plugins/build-mcp-plugins
[ms-portal]: https://dev.teams.microsoft.com/
[ms-auth]: https://learn.microsoft.com/en-us/plugins/plugin-authentication-oauth
[ms-sideload]: https://learn.microsoft.com/en-us/microsoft-365/copilot/agent-essentials/agent-policies/agent-sideload
[ms-registry]: https://learn.microsoft.com/en-us/microsoft-365/copilot/agent-essentials/agent-lifecycle/agent-upload-agents
[ms-pinned]: https://learn.microsoft.com/en-us/plugins/plugin-dynamic-tool-discovery
