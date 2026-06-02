import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import { AtmataViewProvider } from './AtmataViewProvider';

const execAsync = promisify(exec);

export class ConsensusEngine {
	private sandboxDir: string | undefined;
	private workspaceDir: string | undefined;
	public modifiedFiles: Set<string> = new Set();
	private abortController?: AbortController;

	constructor(private viewProvider: vscode.WebviewView) {}

	private appendLog(message: string) {
		this.viewProvider.webview.postMessage({ type: 'log', message });
	}

	public async runConsensusLoop(prompt: string, models: string[], overallGoal?: string) {
		this.abortController = new AbortController();
		try {
		if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder open.');
			return;
		}
		this.workspaceDir = vscode.workspace.workspaceFolders[0].uri.fsPath;
		this.sandboxDir = path.join(this.workspaceDir, '.sandbox');


			await this.createSandbox();

			this.appendLog('Reading workspace files...');
			const filesContent = await this.readWorkspaceFiles();

			this.appendLog(`Workspace files read successfully. Total size: ${(filesContent.length / 1024).toFixed(2)} KB`);

			const initialModel = models[0];
			this.appendLog(`Sending prompt to initial model (${initialModel})...`);

			const initialPrompt = `You are an advanced autonomous AI coding agent. You MUST output your proposed changes STRICTLY using XML tags.
Do NOT use markdown code blocks (e.g. \`\`\`python). Do NOT provide conversational text or explanations.

You have two tools available:

1. Write Files: Use the <file> tag to create or modify code files.
<file name="your_filename.ext">
// Write the actual file content here
</file>

2. Run Terminal Commands: Use the <command> tag to execute terminal commands (e.g. mkdir, gradle, npm).
<command>mkdir -p src/main/java</command>

You can use multiple tags sequentially:
<command>mkdir -p src</command>
<file name="src/main.py">print('hello')</file>

Failure to use the exact XML tags will cause the system to crash.

User Prompt:
${overallGoal ? `OVERALL PROJECT GOAL: ${overallGoal}\nYOUR CURRENT TASK TO EXECUTE NOW: ` : `Your task is: `}${prompt}

Project Files:
${filesContent}`;

			this.appendLog(`Prompt prepared. Total prompt size: ${(initialPrompt.length / 1024).toFixed(2)} KB`);
			const initialResponse = await this.queryOllama(initialModel, initialPrompt);
			this.saveRawResponse(initialModel, 'initial', initialResponse);
			await this.applyXmlChanges(initialResponse);

			// Validators
			for (let i = 1; i < models.length; i++) {
				const validator = models[i];
				this.appendLog(`Running validator: ${validator}...`);
				
				let approved = false;
				let attempts = 0;
				
				while (!approved && attempts < 3) {
					attempts++;
					this.appendLog(`Validator ${validator} (Attempt ${attempts})`);
					
					const runOutput = await this.executeRunCommand();
					const diffContent = await this.getDiffContent();
					
					const validatorPrompt = `You are an AI code validator.
The previous model made the following modifications to the codebase:
${diffContent ? diffContent : '(No modifications were made. The model may have failed to format its output correctly.)'}

When running the code, this was the output:
${runOutput}

Original user prompt:
${prompt}

Review the changes and the test output. 
- If the changes fully satisfy the user prompt and the tests pass, you MUST output ONLY the exact text: <approve>true</approve>
- If there are issues, or if the previous model failed to output changes, you MUST provide the corrected files STRICTLY using this XML format:
<file name="your_filename.ext">content</file>

Do NOT use markdown code blocks. Do NOT provide explanations.`;

					try {
						this.appendLog(`Validator prompt prepared. Size: ${(validatorPrompt.length / 1024).toFixed(2)} KB`);
						const valResponse = await this.queryOllama(validator, validatorPrompt);
						this.saveRawResponse(validator, `validator_attempt_${attempts}`, valResponse);
						
						if (valResponse.includes('<approve>true</approve>')) {
							this.appendLog(`Validator ${validator} approved the changes.`);
							approved = true;
						} else {
							this.appendLog(`Validator ${validator} rejected and provided fixes.`);
							await this.applyXmlChanges(valResponse);
						}
					} catch (err: any) {
						this.appendLog(`Validator ${validator} failed on attempt ${attempts}: ${err.message}`);
					}
				}
			}

			this.appendLog('Consensus loop finished!');
			this.viewProvider.webview.postMessage({ 
				type: 'complete',
				modifiedFiles: Array.from(this.modifiedFiles)
			});

		} catch (error: any) {
			if (error.message === 'Process stopped by user.') {
				vscode.window.showInformationMessage('Atmata synthesis stopped.');
				this.appendLog('Synthesis aborted by user.');
			} else {
				vscode.window.showErrorMessage(`Atmata Error: ${error.message}`);
				this.appendLog(`Error: ${error.message}`);
			}
			this.viewProvider.webview.postMessage({ type: 'stopped' });
			throw error;
		}
	}

	private async createSandbox() {
		if (!this.sandboxDir || !this.workspaceDir) return;

		if (fs.existsSync(this.sandboxDir)) {
			// Sandbox exists, do not overwrite to keep history
			return;
		}
		
		fs.mkdirSync(this.sandboxDir);

		// Copy workspace to sandbox
		const copyRecursiveSync = (src: string, dest: string) => {
			const exists = fs.existsSync(src);
			const stats = exists && fs.statSync(src);
			const isDirectory = exists && stats && stats.isDirectory();
			if (isDirectory) {
				const ignoreDirs = ['.sandbox', '.git', 'node_modules', 'venv', '.venv', '__pycache__', 'dist', 'build', 'out'];
				if (ignoreDirs.includes(path.basename(src))) return;
				if (!fs.existsSync(dest)) fs.mkdirSync(dest);
				fs.readdirSync(src).forEach((childItemName) => {
					copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
				});
			} else {
				fs.copyFileSync(src, dest);
			}
		};

		copyRecursiveSync(this.workspaceDir, this.sandboxDir);
	}

	private saveRawResponse(model: string, stage: string, content: string) {
		if (!this.sandboxDir) return;
		const logDir = path.join(this.sandboxDir, '.atmata_responses');
		if (!fs.existsSync(logDir)) {
			fs.mkdirSync(logDir, { recursive: true });
		}
		const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
		const filename = `${timestamp}_${model.replace(/[:\/]/g, '_')}_${stage}.txt`;
		fs.writeFileSync(path.join(logDir, filename), content);
		this.appendLog(`Saved raw response to .atmata_responses/${filename}`);
	}

	private async readWorkspaceFiles(): Promise<string> {
		if (!this.sandboxDir) return '';
		
		let content = '';
		const readRecursive = (dir: string, base: string) => {
			const files = fs.readdirSync(dir);
			for (const file of files) {
				const fullPath = path.join(dir, file);
				const relPath = path.relative(base, fullPath);
				const stat = fs.statSync(fullPath);
				if (stat.isDirectory()) {
					readRecursive(fullPath, base);
				} else {
					// Read text files heuristically
					if (stat.size < 1000000) { // skip large files
						try {
							const text = fs.readFileSync(fullPath, 'utf8');
							// Basic check to see if it's binary
							if (!text.includes('\\u0000')) {
								content += `\n--- ${relPath.replace(/\\\\/g, '/')} ---\n${text}\n`;
							}
						} catch(e) {}
					}
				}
			}
		};
		readRecursive(this.sandboxDir, this.sandboxDir);
		return content;
	}

	private async queryOllama(model: string, prompt: string): Promise<string> {
		try {
			const response = await fetch('http://127.0.0.1:11434/api/generate', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					model: model,
					prompt: prompt,
					stream: false,
					options: {
						num_ctx: 32768
					}
				}),
				signal: this.abortController?.signal
			});
			if (!response.ok) {
				let errorBody = '';
				try {
					errorBody = await response.text();
				} catch (e) {}
				throw new Error(`Ollama API error: ${response.status} ${response.statusText} - Details: ${errorBody}`);
			}
			const data = await response.json() as any;
			return data.response;
		} catch (error: any) {
			if (error.name === 'AbortError' || (error.cause && error.cause.name === 'AbortError')) {
				throw new Error('Process stopped by user.');
			}
			if (error.message === 'fetch failed' || error.cause?.code === 'ECONNREFUSED') {
				throw new Error('Connection refused. Is Ollama running and accessible on 127.0.0.1:11434?');
			}
			throw new Error(`Failed to query Ollama model ${model}: ${error.message}`);
		}
	}

	private async applyXmlChanges(xml: string) {
		if (!this.sandboxDir) return;
		
		const fileRegex = /<file name="([^"]+)">\s*([\s\S]*?)\s*<\/file>/g;
		const commandRegex = /<command>\s*([\s\S]*?)\s*<\/command>/g;
		
		let match;
		let appliedAny = false;

		// Process commands first
		while ((match = commandRegex.exec(xml)) !== null) {
			const command = match[1].trim();
			appliedAny = true;
			
			// Request user approval via VS Code native dialog
			const selection = await vscode.window.showInformationMessage(
				`Model wants to run command: ${command}`,
				{ modal: true },
				'Approve',
				'Reject'
			);

			if (selection === 'Approve') {
				this.appendLog(`Executing command: ${command}`);
				try {
					await new Promise((resolve, reject) => {
						const exec = require('child_process').exec;
						exec(command, { cwd: this.sandboxDir }, (error: any, stdout: string, stderr: string) => {
							if (error) {
								this.appendLog(`Command stderr: ${stderr}`);
								reject(error);
							} else resolve(stdout);
						});
					});
				} catch (e: any) {
					this.appendLog(`Command failed: ${e.message}`);
					throw new Error(`Terminal command failed: ${command}`);
				}
			} else {
				this.appendLog(`Command rejected: ${command}`);
				throw new Error("Process stopped by user.");
			}
		}

		// Process files
		while ((match = fileRegex.exec(xml)) !== null) {
			const fileName = match[1].trim();
			let fileContent = match[2];
			
			// Reject if the model parroted the template
			if (fileName.includes('your_filename.ext') || fileName.includes('path/to/filename.ext') || fileContent.includes('... full new file content here ...')) {
				this.appendLog(`Warning: Model returned the prompt template literally. Discarding: ${fileName}`);
				continue;
			}
			
			// Clean up markdown blocks accidentally placed inside the XML tags
			fileContent = fileContent.replace(/^```[a-zA-Z]*\r?\n/gm, '').replace(/```\r?\n?$/gm, '');
			
			const targetPath = path.join(this.sandboxDir, fileName);
			if (!targetPath.startsWith(this.sandboxDir)) {
				this.appendLog(`Warning: Model attempted to modify outside sandbox: ${fileName}`);
				continue;
			}

			const dir = path.dirname(targetPath);
			if (!fs.existsSync(dir)) {
				fs.mkdirSync(dir, { recursive: true });
			}

			fs.writeFileSync(targetPath, fileContent.trim());
			this.modifiedFiles.add(fileName);
			this.appendLog(`Applied changes to: ${fileName}`);
			appliedAny = true;
		}

		if (!appliedAny) {
			this.appendLog('No valid <file> or <command> tags found. Attempting to extract markdown code blocks...');
			const mdRegex = /```(\w*)\n([\s\S]*?)```/g;
			let mdMatch;
			let blockCount = 0;
			while ((mdMatch = mdRegex.exec(xml)) !== null) {
				appliedAny = true;
				blockCount++;
				const lang = mdMatch[1].trim().toLowerCase();
				let ext = 'txt';
				if (lang === 'python' || lang === 'py') ext = 'py';
				else if (lang === 'javascript' || lang === 'js') ext = 'js';
				else if (lang === 'typescript' || lang === 'ts') ext = 'ts';
				else if (lang === 'html') ext = 'html';
				
				const fileName = `generated_script_${blockCount}.${ext}`;
				const targetPath = path.join(this.sandboxDir, fileName);
				fs.writeFileSync(targetPath, mdMatch[2].trim());
				this.modifiedFiles.add(fileName);
				this.appendLog(`Applied markdown block to fallback file: ${fileName}`);
			}

			if (!appliedAny) {
				this.appendLog('No code blocks found either. No changes applied.');
			}
		}
	}

	private async executeRunCommand(): Promise<string> {
		if (!this.sandboxDir) return 'No sandbox available.';
		
		// Auto detect run command
		let cmd = '';
		if (fs.existsSync(path.join(this.sandboxDir, 'package.json'))) {
			cmd = 'npm test';
		} else if (fs.existsSync(path.join(this.sandboxDir, 'pytest.ini')) || fs.existsSync(path.join(this.sandboxDir, 'tests'))) {
			cmd = 'pytest';
		} else if (fs.existsSync(path.join(this.sandboxDir, 'main.py'))) {
			cmd = 'python main.py';
		} else {
			return 'Could not automatically infer run command.';
		}

		this.appendLog(`Executing auto-detected command: ${cmd}`);
		try {
			const { stdout, stderr } = await execAsync(cmd, { cwd: this.sandboxDir, timeout: 30000 });
			const output = `STDOUT:\n${stdout}\nSTDERR:\n${stderr}`;
			this.appendLog(`Command finished with success.`);
			return output;
		} catch (error: any) {
			const output = `STDOUT:\n${error.stdout}\nSTDERR:\n${error.stderr}\nERROR:\n${error.message}`;
			this.appendLog(`Command failed.`);
			return output;
		}
	}

	private async getDiffContent(): Promise<string> {
		if (!this.workspaceDir || !this.sandboxDir) return '';
		let diffContent = '';
		for (const file of this.modifiedFiles) {
			const origPath = path.join(this.workspaceDir, file);
			const sandPath = path.join(this.sandboxDir, file);
			let origContent = '';
			let sandContent = '';
			if (fs.existsSync(origPath)) origContent = fs.readFileSync(origPath, 'utf8');
			if (fs.existsSync(sandPath)) sandContent = fs.readFileSync(sandPath, 'utf8');
			
			diffContent += `\n--- ORIGINAL: ${file} ---\n${origContent}\n--- NEW: ${file} ---\n${sandContent}\n`;
		}
		return diffContent;
	}

	public async revertSandbox() {
		if (this.sandboxDir && fs.existsSync(this.sandboxDir)) {
			fs.rmSync(this.sandboxDir, { recursive: true, force: true });
			this.appendLog('Sandbox reverted (deleted).');
		}
		this.modifiedFiles.clear();
	}

	public async showFileDiff(file: string) {
		if (!this.workspaceDir || !this.sandboxDir) return;
		
		const emptyFile = path.join(this.sandboxDir, '.empty');
		if (!fs.existsSync(emptyFile)) {
			fs.writeFileSync(emptyFile, '');
		}

		const origPath = path.join(this.workspaceDir, file);
		const sandPath = path.join(this.sandboxDir, file);
		
		const origUri = fs.existsSync(origPath) ? vscode.Uri.file(origPath) : vscode.Uri.file(emptyFile);
		const sandUri = vscode.Uri.file(sandPath);
		await vscode.commands.executeCommand('vscode.diff', origUri, sandUri, `Diff: ${file}`);
	}

	public stopConsensus() {
		if (this.abortController) {
			this.abortController.abort();
		}
	}

	public async generatePlan(plannerModel: string, chatHistory: {role: string, content: string}[]): Promise<any> {
		this.abortController = new AbortController();
		try {
			this.appendLog(`Querying Planner (${plannerModel})...`);
			let sysPrompt = `You are an expert AI software architect.
Your goal is to understand the user's request and break it down into a sequential, logical series of small, isolated coding tasks.

CRITICAL RULES FOR THE EXECUTOR:
1. HEADLESS ENVIRONMENT: The executor is an autonomous, headless AI agent operating strictly in a terminal inside a specific target directory.
2. NO GUIS: The executor CANNOT install or open GUI applications (like Android Studio, VS Code, or web browsers). It CANNOT "click buttons" or "use default settings in a wizard". 
3. NO HUMAN TASKS: Do not generate instructions meant for a human. All project scaffolding must be done via standard CLI commands (e.g., \`gradle init\`, \`npx create-react-app\`, \`mkdir -p\`) or by manually writing files.
4. ACTIONABLE ONLY: The executor can ONLY create/modify files or run terminal commands. It cannot "review" or "explain" code. 

EVERY task you generate MUST be a direct, actionable instruction (e.g. "Create AndroidManifest.xml and build.gradle", or "Run gradle init in the root directory").

You must output a strict JSON object with NO markdown formatting, NO backticks, and NO conversational text.

If you need more information to formulate a precise plan, output a question:
{"question": "What is the minimum SDK version you want to target?"}

If you have all the information needed, output the final tasks array:
{"tasks": ["Run gradle init in the root directory", "Create MainActivity.kt with basic layout", "Implement the drawing logic in Utils.kt"]}

Conversation History:
`;
			
			for (const msg of chatHistory) {
				sysPrompt += `\n[${msg.role.toUpperCase()}]: ${msg.content}`;
			}
			sysPrompt += `\n\n[PLANNER RESPONSE]:`;
			
			let response = await this.queryOllama(plannerModel, sysPrompt);
			
			// Extract JSON object from response
			const startIdx = response.indexOf('{');
			const endIdx = response.lastIndexOf('}');
			if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
				response = response.substring(startIdx, endIdx + 1);
			}

			const parsed = JSON.parse(response);
			if (parsed.question) {
				this.appendLog(`Planner asked a question.`);
				return { question: parsed.question };
			}
			if (parsed.tasks && Array.isArray(parsed.tasks)) {
				this.appendLog(`Plan generated with ${parsed.tasks.length} tasks.`);
				return { tasks: parsed.tasks.map((t: any) => String(t)) };
			}
			throw new Error("Model did not return a valid JSON object with 'question' or 'tasks'.");
		} catch (error: any) {
			if (error.name === 'AbortError' || (error.cause && error.cause.name === 'AbortError')) {
				this.appendLog('Planning aborted by user.');
				return null;
			}
			throw new Error(`Failed to query planner: ${error.message}`);
		}
	}

	public async applyChanges(prompt: string): Promise<string | undefined> {
		if (!this.workspaceDir || !this.sandboxDir || this.modifiedFiles.size === 0) {
			vscode.window.showInformationMessage('No modified files to apply.');
			return undefined;
		}

		// Apply to workspace
		for (const file of this.modifiedFiles) {
			const origPath = path.join(this.workspaceDir, file);
			const sandPath = path.join(this.sandboxDir, file);
			
			const dir = path.dirname(origPath);
			if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
			
			if (fs.existsSync(sandPath)) {
				fs.copyFileSync(sandPath, origPath);
			}
		}

		// Create Snapshot
		const timestamp = Date.now().toString();
		const historyDir = path.join(this.workspaceDir, '.atmata_history');
		const snapshotDir = path.join(historyDir, timestamp);

		if (!fs.existsSync(historyDir)) fs.mkdirSync(historyDir, { recursive: true });
		fs.mkdirSync(snapshotDir, { recursive: true });

		const copyRecursiveSync = (src: string, dest: string) => {
			const exists = fs.existsSync(src);
			const stats = exists && fs.statSync(src);
			const isDirectory = exists && stats && stats.isDirectory();
			if (isDirectory) {
				const ignoreDirs = ['.atmata_responses'];
				if (ignoreDirs.includes(path.basename(src))) return;
				if (!fs.existsSync(dest)) fs.mkdirSync(dest);
				fs.readdirSync(src).forEach((childItemName) => {
					copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
				});
			} else {
				fs.copyFileSync(src, dest);
			}
		};
		copyRecursiveSync(this.sandboxDir, snapshotDir);

		vscode.window.showInformationMessage('Changes successfully applied and history saved.');
		this.modifiedFiles.clear();
		return timestamp;
	}

	public async revertSnapshot(timestamp: string) {
		if (!this.workspaceDir || !this.sandboxDir) return;
		const snapshotDir = path.join(this.workspaceDir, '.atmata_history', timestamp);
		
		if (!fs.existsSync(snapshotDir)) {
			vscode.window.showErrorMessage('History snapshot not found.');
			return;
		}

		// Copy snapshot back to workspace and sandbox
		const copyRecursiveSync = (src: string, dest: string) => {
			const exists = fs.existsSync(src);
			const stats = exists && fs.statSync(src);
			const isDirectory = exists && stats && stats.isDirectory();
			if (isDirectory) {
				if (!fs.existsSync(dest)) fs.mkdirSync(dest);
				fs.readdirSync(src).forEach((childItemName) => {
					copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
				});
			} else {
				fs.copyFileSync(src, dest);
			}
		};

		copyRecursiveSync(snapshotDir, this.workspaceDir);
		
		// Clean existing sandbox and replace with snapshot
		if (fs.existsSync(this.sandboxDir)) {
			fs.rmSync(this.sandboxDir, { recursive: true, force: true });
		}
		fs.mkdirSync(this.sandboxDir);
		copyRecursiveSync(snapshotDir, this.sandboxDir);

		vscode.window.showInformationMessage('Reverted to history state successfully.');
	}
}
