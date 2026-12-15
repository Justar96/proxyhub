import * as vscode from 'vscode';
import { ModelCacheStore } from './cache';
import { ProxyHubProvider } from './provider';
import { ApiKeyStore } from './secrets';

export async function activate(context: vscode.ExtensionContext) {
	const log = vscode.window.createOutputChannel('ProxyHub', { log: true });
	context.subscriptions.push(log);

	const keys = new ApiKeyStore(context.secrets);
	await keys.migrateFromSettings(log);

	const provider = new ProxyHubProvider(log, keys, new ModelCacheStore(context.globalState));
	context.subscriptions.push(provider);
	context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('proxyhub', provider));

	context.subscriptions.push(
		vscode.commands.registerCommand('proxyhub.manage', async () => {
			const cfg = vscode.workspace.getConfiguration('proxyhub');
			const currentUrl = cfg.get<string>('serverUrl') || 'http://localhost:8317';

			const url = await vscode.window.showInputBox({
				title: vscode.l10n.t('ProxyHub: Server URL'),
				prompt: vscode.l10n.t('CLIProxyAPI (or any OpenAI-compatible) server URL'),
				value: currentUrl,
				ignoreFocusOut: true,
				validateInput: (v) => {
					try {
						const u = new URL(v);
						return u.protocol === 'http:' || u.protocol === 'https:' ? null : vscode.l10n.t('URL must start with http:// or https://');
					} catch {
						return vscode.l10n.t('Enter a valid URL, e.g. http://localhost:8317');
					}
				}
			});
			if (url === undefined) {
				return;
			}

			const hasKey = !!(await keys.get());
			const key = await vscode.window.showInputBox({
				title: vscode.l10n.t('ProxyHub: API Key'),
				prompt: hasKey
					? vscode.l10n.t('A key is saved. Leave empty to keep it, or enter a new key. Enter a single space to remove it.')
					: vscode.l10n.t('API key (leave empty if the server does not require one)'),
				password: true,
				ignoreFocusOut: true,
			});
			if (key === undefined) {
				return;
			}

			await cfg.update('serverUrl', url, vscode.ConfigurationTarget.Global);
			if (key === ' ') {
				await keys.delete();
			} else if (key) {
				await keys.set(key.trim());
			}

			provider.refresh();
			const result = await provider.testConnection();
			if (result.ok) {
				vscode.window.showInformationMessage(vscode.l10n.t('ProxyHub: connected to {0}, {1} models available.', url, result.count));
			} else {
				vscode.window.showWarningMessage(vscode.l10n.t('ProxyHub: settings saved, but {0} is not reachable: {1}', url, result.error));
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('proxyhub.refreshModels', async () => {
			const result = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('ProxyHub: refreshing the model list...') },
				() => provider.testConnection()
			);
			if (result.ok) {
				vscode.window.showInformationMessage(vscode.l10n.t('ProxyHub: {0} models available.', result.count));
			} else {
				vscode.window.showErrorMessage(vscode.l10n.t('ProxyHub: model refresh failed, keeping the cached list: {0}', result.error));
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('proxyhub.showLog', () => log.show())
	);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(async (e) => {
			if (e.affectsConfiguration('proxyhub.apiKey')) {
				await keys.migrateFromSettings(log);
			}
			if (e.affectsConfiguration('proxyhub')) {
				provider.refresh();
			}
		}),
		keys.onDidChange(() => provider.refresh())
	);
}

export function deactivate() {}
