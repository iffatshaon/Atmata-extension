import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ConsensusEngine } from './ConsensusEngine';

export class AtmataViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'atmata.panel';

	private _view?: vscode.WebviewView;
	private _engine?: ConsensusEngine;

	constructor(
		private readonly _context: vscode.ExtensionContext,
	) { }

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this._context.extensionUri]
		};

		const { sequence: sequenceState, history: promptHistory } = this.loadState();

		webviewView.webview.html = this._getHtmlForWebview(webviewView.webview, sequenceState, promptHistory);

		let engine: ConsensusEngine | undefined;
		if (!this._engine) {
			this._engine = new ConsensusEngine(webviewView);
		}

		webviewView.webview.onDidReceiveMessage(async data => {
			switch (data.type) {
				case 'generatePlan': {
					if (!data.plannerModel || (!data.prompt && !data.chatHistory)) {
						vscode.window.showErrorMessage('Planner model and prompt required.');
						return;
					}
					if (!data.models || data.models.length === 0) {
						vscode.window.showErrorMessage('At least one executor model required.');
						return;
					}
					
					this.saveSequence(data.models);
					vscode.window.showInformationMessage('Atmata Planning Started...');

					let chatHistory = data.chatHistory || [];
					if (data.prompt) {
						chatHistory.push({role: 'user', content: data.prompt});
					}

					if (this._engine) {
						try {
							const result = await this._engine.generatePlan(data.plannerModel, chatHistory);
							if (result) {
								if (result.question) {
									chatHistory.push({role: 'assistant', content: result.question});
									this._view?.webview.postMessage({ type: 'plannerQuestion', question: result.question, chatHistory });
								} else if (result.tasks) {
									this._view?.webview.postMessage({ type: 'planGenerated', tasks: result.tasks, chatHistory });
								}
							} else {
								this._view?.webview.postMessage({ type: 'stopped' });
							}
						} catch (e: any) {
							vscode.window.showErrorMessage(`Planning Error: ${e.message}`);
							this._view?.webview.postMessage({ type: 'stopped' });
						}
					}
					break;
				}
				case 'executePlan': {
					if (this._engine) {
						try {
							for (const task of data.tasks) {
								this._view?.webview.postMessage({ type: 'taskStart', task });
								await this._engine.runConsensusLoop(task, data.models, data.prompt);
								this._view?.webview.postMessage({ type: 'taskDone', task });
							}
							this._view?.webview.postMessage({ 
								type: 'complete',
								modifiedFiles: Array.from(this._engine.modifiedFiles)
							});
						} catch (e: any) {
							// Already handled and logged by ConsensusEngine
						}
					}
					break;
				}
				case 'applyChanges': {
					if (this._engine) {
						const snapshotId = await this._engine.applyChanges(data.prompt);
						if (snapshotId) {
							const { history: currentHistory } = this.loadState();
							currentHistory.unshift({ prompt: data.prompt, timestamp: Date.now(), id: snapshotId });
							this.saveHistory(currentHistory);
							this._view?.webview.postMessage({ type: 'applied', history: currentHistory });
						}
					} else {
						vscode.window.showErrorMessage('No active consensus session.');
					}
					break;
				}
				case 'viewFileDiff': {
					if (this._engine) {
						await this._engine.showFileDiff(data.file);
					}
					break;
				}
				case 'revertSandbox': {
					if (this._engine && data.id) {
						await this._engine.revertSnapshot(data.id);
						
						// Remove reverted history and all subsequent history
						const { history: currentHistory } = this.loadState();
						const targetIndex = currentHistory.findIndex((h: any) => h.id === data.id);
						if (targetIndex !== -1) {
							const newHistory = currentHistory.slice(targetIndex);
							this.saveHistory(newHistory);
							this._view?.webview.postMessage({ type: 'historyUpdated', history: newHistory });
						}
					}
					break;
				}
				case 'stopSynthesis': {
					if (this._engine) {
						this._engine.stopConsensus();
					}
					break;
				}
				case 'clearHistory': {
					this.saveHistory([]);
					this._view?.webview.postMessage({ type: 'historyUpdated', history: [] });
					break;
				}
			}
		});
	}

	private getHistoryDir(): string | undefined {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) return undefined;
		return path.join(folders[0].uri.fsPath, '.atmata_history');
	}

	private loadState(): { sequence: string[], history: any[] } {
		const dir = this.getHistoryDir();
		if (!dir) return { sequence: [], history: [] };
		
		let sequence = [];
		let history = [];
		try {
			if (fs.existsSync(path.join(dir, 'sequence.json'))) {
				sequence = JSON.parse(fs.readFileSync(path.join(dir, 'sequence.json'), 'utf8'));
			}
			if (fs.existsSync(path.join(dir, 'history.json'))) {
				history = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
			}
		} catch (e) {}
		return { sequence, history };
	}

	private saveSequence(sequence: string[]) {
		const dir = this.getHistoryDir();
		if (!dir) return;
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'sequence.json'), JSON.stringify(sequence, null, 2));
	}

	private saveHistory(history: any[]) {
		const dir = this.getHistoryDir();
		if (!dir) return;
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(history, null, 2));
	}

	public appendLog(message: string) {
		if (this._view) {
			this._view.webview.postMessage({ type: 'log', message });
		}
	}

	public synthesisComplete() {
		if (this._view) {
			this._view.webview.postMessage({ type: 'complete' });
		}
	}

	private _getHtmlForWebview(webview: vscode.Webview, sequenceState: string[], promptHistory: string[]) {
		return `<!DOCTYPE html>
			<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<title>Atmata</title>
				<style>
					body {
						font-family: var(--vscode-font-family);
						color: var(--vscode-foreground);
						background-color: var(--vscode-editor-background);
						padding: 10px;
						display: flex;
						flex-direction: column;
						height: 100vh;
						box-sizing: border-box;
					}
					#main-content {
						flex: 1;
						overflow-y: auto;
					}
					#history-panel {
						border-top: 1px solid var(--vscode-panel-border);
						padding-top: 10px;
						min-height: 150px;
						max-height: 40%;
						overflow-y: auto;
					}
					textarea {
						width: 100%;
						height: 100px;
						margin-bottom: 10px;
						background-color: var(--vscode-input-background);
						color: var(--vscode-input-foreground);
						border: 1px solid var(--vscode-input-border);
						padding: 5px;
						box-sizing: border-box;
						resize: vertical;
					}
					button {
						background-color: var(--vscode-button-background);
						color: var(--vscode-button-foreground);
						border: none;
						padding: 8px 12px;
						cursor: pointer;
						margin-bottom: 5px;
						width: 100%;
					}
					button:hover {
						background-color: var(--vscode-button-hoverBackground);
					}
					select {
						width: 100%;
						margin-bottom: 10px;
						background-color: var(--vscode-dropdown-background);
						color: var(--vscode-dropdown-foreground);
						border: 1px solid var(--vscode-dropdown-border);
						padding: 5px;
					}
					#sequence-list {
						list-style-type: decimal;
						padding-left: 20px;
						margin-bottom: 15px;
					}
					#sequence-list li {
						margin-bottom: 5px;
						display: flex;
						justify-content: space-between;
					}
					.remove-btn {
						background-color: transparent;
						color: var(--vscode-errorForeground);
						border: none;
						cursor: pointer;
						padding: 0;
						width: auto;
					}
					.remove-btn:hover {
						text-decoration: underline;
						background-color: transparent;
					}
					#logs {
						margin-top: 20px;
						background: var(--vscode-textCodeBlock-background);
						padding: 10px;
						white-space: pre-wrap;
						font-family: monospace;
						font-size: 12px;
						max-height: 200px;
						overflow-y: auto;
						display: none;
					}
					#actions {
						display: none;
						margin-top: 15px;
					}
					#history-list {
						list-style-type: none;
						padding-left: 0;
						margin-bottom: 15px;
					}
					#history-list li {
						background: var(--vscode-editor-inactiveSelectionBackground);
						margin-bottom: 5px;
						padding: 5px;
						cursor: pointer;
						font-size: 12px;
						border-radius: 3px;
					}
					#history-list li:hover {
						background: var(--vscode-editor-selectionBackground);
					}
				</style>
			</head>
			<body>
				<div id="main-content">
					<h3>Planner Model</h3>
					<select id="planner-model-select">
						<option value="">Loading models...</option>
					</select>

					<h3>Executor Sequence</h3>
					<select id="model-select">
						<option value="">Loading models...</option>
					</select>
					<button id="add-model-btn">Add to Sequence</button>

					<h3>Executor Model Sequence</h3>
					<ol id="sequence-list"></ol>

					<h3>Prompt</h3>
					<textarea id="prompt-input" placeholder="Enter instructions here..."></textarea>
					
					<div id="qa-container" style="display: none; margin-bottom: 15px; border: 1px solid var(--vscode-panel-border); padding: 10px;">
						<div id="qa-history" style="max-height: 150px; overflow-y: auto; margin-bottom: 10px; font-size: 12px;"></div>
						<input type="text" id="qa-input" style="width: 100%; box-sizing: border-box; background-color: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 5px; margin-bottom: 5px;" placeholder="Answer the question..."/>
						<button id="qa-submit-btn">Submit Answer</button>
					</div>

					<button id="start-btn">Generate Plan</button>
					<button id="stop-btn" style="display: none; background-color: var(--vscode-errorForeground); color: white;">Stop</button>

					<div id="plan-container" style="display: none; margin-top: 15px;">
						<h4>Implementation Plan</h4>
						<ol id="plan-list"></ol>
						<textarea id="plan-feedback" placeholder="Provide feedback to revise the plan..." style="height: 50px;"></textarea>
						<button id="revise-plan-btn" style="background-color: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground);">Revise Plan</button>
						<button id="execute-plan-btn" style="background-color: var(--vscode-testing-iconPassed); color: var(--vscode-editor-background); font-weight: bold;">Execute Plan</button>
					</div>

					<div id="logs"></div>

					<div id="actions">
						<h4>Modified Files:</h4>
						<ul id="modified-files-list"></ul>
						<button id="apply-btn" style="background-color: var(--vscode-testing-iconPassed); color: var(--vscode-editor-background); font-weight: bold;">Apply All Changes</button>
					</div>
				</div>

				<div id="history-panel">
					<div style="display: flex; justify-content: space-between; align-items: center;">
						<h3 style="margin: 0;">History</h3>
						<button id="clear-history-btn" style="width: auto; padding: 4px 8px; font-size: 11px; background-color: var(--vscode-errorForeground); color: white;">Clear All</button>
					</div>
					<ul id="history-list"></ul>
				</div>

				<script>
					const vscode = acquireVsCodeApi();
					
					const initialSequence = ${JSON.stringify(sequenceState)};
					const promptHistory = ${JSON.stringify(promptHistory)};
					
					const plannerModelSelect = document.getElementById('planner-model-select');
					const modelSelect = document.getElementById('model-select');
					const addModelBtn = document.getElementById('add-model-btn');
					const sequenceList = document.getElementById('sequence-list');
					const promptInput = document.getElementById('prompt-input');
					const startBtn = document.getElementById('start-btn');
					const stopBtn = document.getElementById('stop-btn');
					const logsDiv = document.getElementById('logs');
					const actionsDiv = document.getElementById('actions');
					const applyBtn = document.getElementById('apply-btn');
					const clearHistoryBtn = document.getElementById('clear-history-btn');

					const planContainer = document.getElementById('plan-container');
					const planList = document.getElementById('plan-list');
					const planFeedback = document.getElementById('plan-feedback');
					const revisePlanBtn = document.getElementById('revise-plan-btn');
					const executePlanBtn = document.getElementById('execute-plan-btn');

					const qaContainer = document.getElementById('qa-container');
					const qaHistory = document.getElementById('qa-history');
					const qaInput = document.getElementById('qa-input');
					const qaSubmitBtn = document.getElementById('qa-submit-btn');

					const historyList = document.getElementById('history-list');
					const modifiedFilesList = document.getElementById('modified-files-list');

					let sequence = initialSequence || [];

					let activePrompt = '';
					let currentPlan = [];
					let currentChatHistory = [];

					function renderHistory(historyArray) {
						historyList.innerHTML = '';
						if (historyArray && historyArray.length > 0) {
							historyArray.forEach(hist => {
								if (typeof hist === 'string' || !hist.prompt) return;
								
								const li = document.createElement('li');
								const timeString = new Date(hist.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
								
								li.innerHTML = \`<div style="font-weight: bold;">\${timeString}</div>
												<div style="margin-bottom: 5px;">\${hist.prompt.length > 50 ? hist.prompt.substring(0, 50) + '...' : hist.prompt}</div>
												<button style="width: auto; padding: 2px 6px; font-size: 10px; background: var(--vscode-errorForeground);" onclick="revertHistory('\${hist.id}')">Revert</button>\`;
								historyList.appendChild(li);
							});
						}
					}
					renderHistory(promptHistory);

					window.revertHistory = function(id) {
						vscode.postMessage({ type: 'revertSandbox', id: id });
					};

					renderSequence();

					fetch('http://127.0.0.1:11434/api/tags')
						.then(res => res.json())
						.then(data => {
							modelSelect.innerHTML = '';
							plannerModelSelect.innerHTML = '';
							if (data.models && data.models.length > 0) {
								data.models.forEach(model => {
									const option = document.createElement('option');
									option.value = model.name;
									option.textContent = model.name;
									modelSelect.appendChild(option);

									const pOption = document.createElement('option');
									pOption.value = model.name;
									pOption.textContent = model.name;
									plannerModelSelect.appendChild(pOption);
								});
							} else {
								modelSelect.innerHTML = '<option value="">No models found</option>';
								plannerModelSelect.innerHTML = '<option value="">No models found</option>';
							}
						})
						.catch(err => {
							modelSelect.innerHTML = '<option value="">Error fetching models</option>';
							plannerModelSelect.innerHTML = '<option value="">Error fetching models</option>';
						});

					addModelBtn.addEventListener('click', () => {
						const model = modelSelect.value;
						if (model) {
							sequence.push(model);
							renderSequence();
						}
					});

					function renderSequence() {
						sequenceList.innerHTML = '';
						sequence.forEach((mod, index) => {
							const li = document.createElement('li');
							li.textContent = mod;
							const removeBtn = document.createElement('button');
							removeBtn.textContent = 'Remove';
							removeBtn.className = 'remove-btn';
							removeBtn.onclick = () => {
								sequence.splice(index, 1);
								renderSequence();
							};
							li.appendChild(removeBtn);
							sequenceList.appendChild(li);
						});
					}

					startBtn.addEventListener('click', () => {
						const prompt = promptInput.value;
						activePrompt = prompt;
						currentChatHistory = []; // Reset on new start
						logsDiv.style.display = 'block';
						logsDiv.innerHTML = '';
						actionsDiv.style.display = 'none';
						planContainer.style.display = 'none';
						qaContainer.style.display = 'none';
						
						startBtn.style.display = 'none';
						stopBtn.style.display = 'block';
						modelSelect.disabled = true;
						plannerModelSelect.disabled = true;
						addModelBtn.disabled = true;

						vscode.postMessage({
							type: 'generatePlan',
							prompt: prompt,
							plannerModel: plannerModelSelect.value,
							models: sequence,
							chatHistory: currentChatHistory
						});
					});

					qaSubmitBtn.addEventListener('click', () => {
						const answer = qaInput.value;
						if (!answer) return;
						qaInput.value = '';
						
						currentChatHistory.push({role: 'user', content: answer});
						
						qaContainer.style.display = 'none';
						logsDiv.style.display = 'block';
						logsDiv.innerHTML = 'Sending answer...<br/>';

						vscode.postMessage({
							type: 'generatePlan',
							plannerModel: plannerModelSelect.value,
							models: sequence,
							chatHistory: currentChatHistory
						});
					});

					revisePlanBtn.addEventListener('click', () => {
						const feedback = planFeedback.value;
						if (!feedback) return;

						logsDiv.style.display = 'block';
						logsDiv.innerHTML = 'Sending feedback to Planner...<br/>';
						planContainer.style.display = 'none';
						stopBtn.style.display = 'block';

						// Add feedback as user message
						currentChatHistory.push({role: 'user', content: "FEEDBACK ON PLAN: " + feedback});

						vscode.postMessage({
							type: 'generatePlan',
							plannerModel: plannerModelSelect.value,
							models: sequence,
							chatHistory: currentChatHistory
						});
					});

					executePlanBtn.addEventListener('click', () => {
						logsDiv.style.display = 'block';
						logsDiv.innerHTML = 'Executing Plan...<br/>';
						planContainer.style.display = 'none';
						stopBtn.style.display = 'block';

						vscode.postMessage({
							type: 'executePlan',
							tasks: currentPlan,
							prompt: activePrompt,
							models: sequence
						});
					});

					stopBtn.addEventListener('click', () => {
						vscode.postMessage({ type: 'stopSynthesis' });
					});

					applyBtn.addEventListener('click', () => {
						vscode.postMessage({ type: 'applyChanges', prompt: activePrompt });
					});

					clearHistoryBtn.addEventListener('click', () => {
						vscode.postMessage({ type: 'clearHistory' });
					});

					window.addEventListener('message', event => {
						const message = event.data;
						switch (message.type) {
							case 'plannerQuestion':
								stopBtn.style.display = 'none';
								startBtn.style.display = 'block';
								startBtn.textContent = 'Restart Plan';
								modelSelect.disabled = false;
								plannerModelSelect.disabled = false;
								addModelBtn.disabled = false;
								
								currentChatHistory = message.chatHistory;
								qaContainer.style.display = 'block';
								qaHistory.innerHTML = '';
								currentChatHistory.forEach(msg => {
									const roleStr = msg.role === 'user' ? '<b style="color:var(--vscode-terminal-ansiBlue)">You:</b> ' : '<b style="color:var(--vscode-terminal-ansiGreen)">Planner:</b> ';
									qaHistory.innerHTML += roleStr + msg.content + '<br/><br/>';
								});
								qaHistory.scrollTop = qaHistory.scrollHeight;
								qaInput.focus();
								break;
							case 'planGenerated':
								stopBtn.style.display = 'none';
								startBtn.style.display = 'block';
								startBtn.textContent = 'Restart Plan';
								modelSelect.disabled = false;
								plannerModelSelect.disabled = false;
								addModelBtn.disabled = false;
								
								currentChatHistory = message.chatHistory;
								currentPlan = message.tasks;
								planList.innerHTML = '';
								currentPlan.forEach((task, i) => {
									const li = document.createElement('li');
									li.textContent = task;
									li.id = 'task-item-' + i;
									planList.appendChild(li);
								});
								planFeedback.value = '';
								planContainer.style.display = 'block';
								break;
							case 'taskStart':
								logsDiv.innerHTML += '<b>Starting Task:</b> ' + message.task + '<br/>';
								logsDiv.scrollTop = logsDiv.scrollHeight;
								break;
							case 'taskDone':
								logsDiv.innerHTML += '<span style="color: var(--vscode-testing-iconPassed)"><b>Completed:</b> ' + message.task + '</span><br/><br/>';
								logsDiv.scrollTop = logsDiv.scrollHeight;
								break;
							case 'log':
								logsDiv.innerHTML += message.message + '<br/>';
								logsDiv.scrollTop = logsDiv.scrollHeight;
								break;
							case 'complete':
								actionsDiv.style.display = 'block';
								startBtn.style.display = 'block';
								stopBtn.style.display = 'none';
								modelSelect.disabled = false;
								addModelBtn.disabled = false;

								modifiedFilesList.innerHTML = '';
								if (message.modifiedFiles && message.modifiedFiles.length > 0) {
									message.modifiedFiles.forEach(file => {
										const li = document.createElement('li');
										li.textContent = file;
										li.style.cursor = 'pointer';
										li.style.textDecoration = 'underline';
										li.style.color = 'var(--vscode-textLink-foreground)';
										li.style.marginBottom = '5px';
										li.onclick = () => vscode.postMessage({ type: 'viewFileDiff', file: file });
										modifiedFilesList.appendChild(li);
									});
								} else {
									modifiedFilesList.innerHTML = '<li>No files modified.</li>';
								}
								break;
							case 'stopped':
								startBtn.style.display = 'block';
								stopBtn.style.display = 'none';
								modelSelect.disabled = false;
								plannerModelSelect.disabled = false;
								addModelBtn.disabled = false;
								break;
							case 'applied':
								promptInput.value = '';
								actionsDiv.style.display = 'none';
								logsDiv.style.display = 'none';
								renderHistory(message.history);
								break;
							case 'historyUpdated':
								renderHistory(message.history);
								break;
						}
					});
				</script>
			</body>
			</html>`;
	}
}
