import * as vscode from "vscode";

const SECRET_KEY = "proxyhub.apiKey";

/**
 * Stores the server API key in VS Code's SecretStorage (OS keychain) instead of settings.json.
 * A key found in the legacy `proxyhub.apiKey` setting is moved into SecretStorage and removed from settings.
 */
export class ApiKeyStore {
    readonly onDidChange: vscode.Event<void>;

    constructor(private readonly secrets: vscode.SecretStorage) {
        const emitter = new vscode.EventEmitter<void>();
        secrets.onDidChange((e) => {
            if (e.key === SECRET_KEY) {
                emitter.fire();
            }
        });
        this.onDidChange = emitter.event;
    }

    async get(): Promise<string> {
        return (await this.secrets.get(SECRET_KEY)) ?? "";
    }

    async set(value: string): Promise<void> {
        await this.secrets.store(SECRET_KEY, value);
    }

    async delete(): Promise<void> {
        await this.secrets.delete(SECRET_KEY);
    }

    /** Moves a plain-text key out of user/workspace settings. Safe to call repeatedly. */
    async migrateFromSettings(log?: vscode.LogOutputChannel): Promise<void> {
        const cfg = vscode.workspace.getConfiguration("proxyhub");
        const inspected = cfg.inspect<string>("apiKey");
        if (!inspected) {
            return;
        }
        const scopes: Array<[string | undefined, vscode.ConfigurationTarget]> = [
            [inspected.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder],
            [inspected.workspaceValue, vscode.ConfigurationTarget.Workspace],
            [inspected.globalValue, vscode.ConfigurationTarget.Global],
        ];
        // The most specific non-empty value wins, matching how settings resolve.
        const value = scopes.map(([v]) => v?.trim()).find((v) => !!v);
        if (!value) {
            return;
        }
        await this.set(value);
        for (const [v, target] of scopes) {
            if (v !== undefined) {
                try {
                    await cfg.update("apiKey", undefined, target);
                } catch (err) {
                    log?.warn(`Could not remove proxyhub.apiKey from settings (${vscode.ConfigurationTarget[target]}): ${(err as Error).message}`);
                }
            }
        }
        log?.info("Moved the API key from settings.json to secure storage.");
    }
}
