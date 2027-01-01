/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { Emitter } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { runWithFakedTimers } from '../../../../../base/test/common/virtualScheduling/index.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { IChat, ISession } from '../../../../services/sessions/common/session.js';
import { ISessionChangesService } from '../../../../services/sessions/common/sessionChangesService.js';
import { IChatWidget, IChatWidgetService } from '../../../chat/browser/chat.js';
import { IAgentsViewProvidersService } from '../../browser/agentsView/agentsViewProviders.js';
import { ISessionChange, ISessionsManagementService } from '../../common/sessionsManagement.js';
import { WorkspaceChatHandoff } from '../../electron-browser/workspaceChatHandoff.contribution.js';

suite('Workspace Chat Handoff', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	function setup() {
		const chatResource = URI.parse('agent-host-copilot:/session#peer');
		const owner = {
			session: upcastPartial<ISession>({ resource: chatResource.with({ fragment: '' }) }),
			chat: upcastPartial<IChat>({ resource: chatResource }),
		};
		const editorResource = URI.parse('multi-diff-editor:/session');
		const editor = disposables.add(new class extends EditorInput {
			override readonly typeId = 'test.changes';
			override readonly resource = editorResource;
		}());
		const published = disposables.add(new Emitter<readonly ISessionChange[]>());
		const lookup = new DeferredPromise<void>();
		let listed = false;
		let holds = 0;
		const opened: { resource: URI; changesetId: string }[] = [];
		const warnings: string[] = [];
		const handoff = disposables.add(new WorkspaceChatHandoff(
			upcastPartial<IChatWidgetService>({ openSession: async () => upcastPartial<IChatWidget>({}) }),
			upcastPartial<IWorkbenchLayoutService>({ setPartHidden: () => { } }),
			upcastPartial<IAgentsViewProvidersService>({
				acquire: () => {
					holds++;
					return toDisposable(() => holds--);
				}
			}),
			upcastPartial<ISessionsManagementService>({
				getSession: () => undefined,
				getSessionForChatResource: () => {
					void lookup.complete();
					return listed && holds > 0 ? owner : undefined;
				},
				onDidChangeSession: published.event,
			}),
			upcastPartial<ISessionChangesService>({
				getChangesEditorResource: () => editorResource,
				openChatChangesEditor: async (resource, changesetId) => {
					opened.push({ resource, changesetId });
					return true;
				},
			}),
			upcastPartial<IEditorService>({ findEditors: () => [{ editor, groupId: 1 }] }),
			upcastPartial<INotificationService>({ warn: message => warnings.push(String(message)) }),
			new NullLogService(),
		));
		return {
			editor, opened, warnings, lookup,
			open: () => handoff.open(chatResource.toString(), { changesetId: 'branch' }),
			publish: () => {
				listed = true;
				published.fire([]);
			},
			holds: () => holds,
			chatResource,
		};
	}

	test('waits for the requested chat and keeps its providers until Changes closes', async () => {
		const test = setup();
		const opening = test.open();
		await test.lookup.p;
		test.publish();
		await opening;
		const holdsWithEditor = test.holds();
		test.editor.dispose();
		assert.deepStrictEqual(
			{ opened: test.opened, warnings: test.warnings, holdsWithEditor, holdsAfterClose: test.holds() },
			{ opened: [{ resource: test.chatResource, changesetId: 'branch' }], warnings: [], holdsWithEditor: 1, holdsAfterClose: 0 },
		);
	});

	test('releases providers and reports a chat that never becomes available', () => runWithFakedTimers({}, async () => {
		const test = setup();
		await test.open();
		assert.deepStrictEqual({ opened: test.opened, warnings: test.warnings.length, holds: test.holds() }, { opened: [], warnings: 1, holds: 0 });
	}));
});
