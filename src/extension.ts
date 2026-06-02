import * as vscode from 'vscode';
import { AtmataViewProvider } from './AtmataViewProvider';

export function activate(context: vscode.ExtensionContext) {
	console.log('Atmata extension is now active!');

	const provider = new AtmataViewProvider(context);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(AtmataViewProvider.viewType, provider)
	);
}

export function deactivate() {}
