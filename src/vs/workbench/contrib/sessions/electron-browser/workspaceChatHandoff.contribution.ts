/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isObject } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { ipcRenderer } from '../../../../base/parts/sandbox/electron-browser/globals.js';
import { localize } from '../../../../nls.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { ISessionChangesService } from '../../../services/sessions/common/sessionChangesService.js';
import { ChatViewPaneTarget, IChatWidgetService } from '../../chat/browser/chat.js';
import { IAgentsViewProvidersService } from '../browser/agentsView/agentsViewProviders.js';
import { SESSION_OPEN_WAIT_TIMEOUT, waitForSessionChat } from '../browser/sessionOpen.js';
import { ISessionsManagementService } from '../common/sessionsManagement.js';

export class WorkspaceChatHandoff extends Disposable {

	private readonly pending = this._register(new MutableDisposable());
	private readonly changesEditors = this._register(new DisposableMap<EditorInput, DisposableStore>());

	constructor(
		@IChatWidgetService private readonly chatWidgetService: IChatWidgetService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IAgentsViewProvidersService private readonly providersService: IAgentsViewProvidersService,
		@ISessionsManagementService private readonly sessionsManagementService: ISessionsManagementService,
		@ISessionChangesService private readonly sessionChangesService: ISessionChangesService,
		@IEditorService private readonly editorService: IEditorService,
		@INotificationService private readonly notificationService: INotificationService,
		@ILogService logService: ILogService,
	) {
		super();
		const listener = (_: unknown, resource: unknown, codeLayout: unknown) => {
			if (typeof resource !== 'string') {
				logService.warn('vscode:openChatSession received an invalid session resource');
				return;
			}
			logService.trace('vscode:openChatSession', resource);
			this.open(resource, codeLayout).catch(err => logService.error('vscode:openChatSession failed', err));
		};
		ipcRenderer.on('vscode:openChatSession', listener);
		this._register(toDisposable(() => ipcRenderer.removeListener('vscode:openChatSession', listener)));
	}

	async open(resource: string, codeLayout: unknown): Promise<void> {
		const sessionResource = URI.parse(resource);
		const layout = isObject(codeLayout) ? codeLayout as { changesetId?: unknown } : undefined;
		const changesetId = typeof layout?.changesetId === 'string' ? layout.changesetId : undefined;
		const source = new CancellationTokenSource();
		const token = source.token;
		const pending = toDisposable(() => source.dispose(true));
		this.pending.value = pending;
		const providers = changesetId !== undefined ? this.providersService.acquire() : undefined;
		try {
			const widget = await this.chatWidgetService.openSession(sessionResource, ChatViewPaneTarget);
			if (token.isCancellationRequested || !layout) {
				return;
			}

			this.layoutService.setPartHidden(false, Parts.EDITOR_PART);
			if (changesetId === undefined) {
				return;
			}
			const owner = widget && await waitForSessionChat(this.sessionsManagementService, sessionResource, token, SESSION_OPEN_WAIT_TIMEOUT);
			if (token.isCancellationRequested) {
				return;
			}
			if (owner && await this.sessionChangesService.openChatChangesEditor(owner.chat.resource, changesetId)) {
				const editorResource = this.sessionChangesService.getChangesEditorResource(owner.session.resource, owner.chat.resource);
				const editor = this.editorService.findEditors(editorResource).find(({ editor }) => !editor.isDisposed())?.editor;
				if (editor && !this._store.isDisposed) {
					if (!this.changesEditors.has(editor)) {
						const store = new DisposableStore();
						this.changesEditors.set(editor, store);
						store.add(this.providersService.acquire());
						store.add(Event.once(editor.onWillDispose)(() => this.changesEditors.deleteAndDispose(editor)));
					}
					return;
				}
			}
			if (!token.isCancellationRequested) {
				this.notificationService.warn(localize('workspaceChat.cannotOpenChanges', "Could not open the session's changes in this workspace."));
			}
		} finally {
			providers?.dispose();
			if (this.pending.value === pending) {
				this.pending.clear();
			}
		}
	}
}

registerWorkbenchContribution2('workbench.contrib.workspaceChatHandoff', WorkspaceChatHandoff, WorkbenchPhase.BlockRestore);
