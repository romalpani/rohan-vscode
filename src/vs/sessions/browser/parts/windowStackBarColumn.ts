/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../base/browser/dom.js';
import { ISerializableView } from '../../../base/browser/ui/grid/grid.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../base/common/lifecycle.js';
import { Schemas } from '../../../base/common/network.js';
import { autorun, IObservable, observableSignalFromEvent, observableValue } from '../../../base/common/observable.js';
import { basename, extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../platform/label/common/label.js';
import { WINDOW_STACKS_SETTING } from '../../../platform/window/common/windowStacks.js';
import { isSingleFolderWorkspaceIdentifier } from '../../../platform/workspace/common/workspace.js';
import { IWindowStackSuggestion, WINDOW_STACK_BAR_WIDTH, WindowStackBar } from '../../../workbench/browser/parts/windowStackBar/windowStackBar.js';
import { getSessionFolderToOpen } from '../../../workbench/contrib/sessions/browser/openInVSCodeUtils.js';
import { ISessionsService } from '../../../workbench/contrib/sessions/browser/sessionsService.js';
import { OPEN_SESSION_IN_VSCODE_COMMAND_ID } from '../../../workbench/contrib/sessions/common/sessionCommands.js';
import { IHostService } from '../../../workbench/services/host/browser/host.js';
import { IChat, ISession } from '../../../workbench/services/sessions/common/session.js';
import { IWindowStackService } from '../../../workbench/services/windowStack/common/windowStack.js';

/**
 * The first column of the Agents window's content row, below the title bar, which shows the bar of the window stack of
 * the window while it is in one (see `window.stackWindows`). Editor windows show the same bar at the same place, over
 * the top of their activity bar, so that the bar stays in place when the stack switches windows.
 */
export class WindowStackBarColumn extends Disposable implements ISerializableView {

	static readonly ID = 'workbench.parts.windowStackBarColumn';

	readonly element = $('.window-stack-bar-column');

	readonly minimumWidth = WINDOW_STACK_BAR_WIDTH;
	readonly maximumWidth = WINDOW_STACK_BAR_WIDTH;
	readonly minimumHeight = 0;
	readonly maximumHeight = Number.POSITIVE_INFINITY;

	readonly onDidChange = Event.None;

	private readonly _onDidChangeVisibility = this._register(new Emitter<boolean>());
	/** Fires when the window joins or leaves a window stack, which shows or hides the column. */
	readonly onDidChangeVisibility = this._onDidChangeVisibility.event;

	/** Only while window stacks are on, so that windows without them never ask for their stack. */
	private bar: WindowStackBar | undefined;
	private readonly barDisposables = this._register(new MutableDisposable<DisposableStore>());

	private _visible = false;
	get visible(): boolean { return this._visible; }

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IInstantiationService private readonly instantiationService: IInstantiationService
	) {
		super();

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(WINDOW_STACKS_SETTING)) {
				this.updateBar();
			}
		}));
		this.updateBar();
	}

	private updateBar(): void {
		const enabled = this.configurationService.getValue<boolean>(WINDOW_STACKS_SETTING) === true;
		if (enabled && !this.bar) {
			const disposables = this.barDisposables.value = new DisposableStore();
			const suggestion = disposables.add(this.instantiationService.createInstance(SessionWorkspaceSuggestion));
			const bar = this.bar = disposables.add(this.instantiationService.createInstance(WindowStackBar, { overlay: false, separator: false, suggestion: suggestion.suggestion }));
			append(this.element, bar.element);
			disposables.add(bar.onDidChangeHeight(() => this.updateVisibility()));
		} else if (!enabled && this.bar) {
			this.bar = undefined;
			this.barDisposables.clear();
		}

		this.updateVisibility();
	}

	private updateVisibility(): void {
		const visible = !!this.bar && this.bar.height > 0;
		if (visible !== this._visible) {
			this._visible = visible;
			this._onDidChangeVisibility.fire(visible);
		}
	}

	layout(width: number, height: number): void {
		// The bar has the height of its items
	}

	toJSON(): object {
		return { type: WindowStackBarColumn.ID };
	}
}

/**
 * The workspace of the session the Agents window shows while no window shows it, which the bar of its window stack offers
 * to open with the session. Only a session in one local folder, rather than in a workspace file, offers its workspace.
 */
class SessionWorkspaceSuggestion extends Disposable {

	private readonly _suggestion = observableValue<IWindowStackSuggestion | undefined>(this, undefined);
	readonly suggestion: IObservable<IWindowStackSuggestion | undefined> = this._suggestion;

	private updateRequest = 0;

	/** What the current suggestion opens, so that the bar renders again only when that changes. */
	private suggested: { readonly session: ISession; readonly chat: IChat | undefined; readonly folder: URI } | undefined;

	constructor(
		@ISessionsService sessionsService: ISessionsService,
		@IWindowStackService windowStackService: IWindowStackService,
		@IHostService private readonly hostService: IHostService,
		@ILabelService private readonly labelService: ILabelService,
		@ICommandService private readonly commandService: ICommandService
	) {
		super();

		const onDidChangeFocus = observableSignalFromEvent(this, hostService.onDidChangeFocus);
		this._register(autorun(reader => {
			windowStackService.stack.read(reader); // windows of the stack open and close
			onDidChangeFocus.read(reader); // windows of other stacks may have opened or closed meanwhile

			const host = sessionsService.gridHost;
			const session = host.session.read(reader);
			const chat = host.chat.read(reader);
			const workspace = (chat ?? session?.mainChat.read(reader))?.workspace.read(reader);
			const folder = workspace?.folders.length === 1 && !workspace.workspaceConfig ? getSessionFolderToOpen(workspace.folders[0], true) : undefined;
			this.update(session, chat, folder?.scheme === Schemas.file ? folder : undefined);
		}));
	}

	private async update(session: ISession | undefined, chat: IChat | undefined, folder: URI | undefined): Promise<void> {
		const request = ++this.updateRequest;
		if (!session || !folder) {
			this.suggested = undefined;
			this._suggestion.set(undefined, undefined);
			return;
		}

		const windows = await this.hostService.getWindows({ includeAuxiliaryWindows: false });

		// Only the latest request applies, so that a slower earlier answer cannot replace it
		if (request !== this.updateRequest) {
			return;
		}

		const isOpen = windows.some(window => isSingleFolderWorkspaceIdentifier(window.workspace) && extUriBiasedIgnorePathCase.isEqual(window.workspace.uri, folder));
		if (isOpen) {
			this.suggested = undefined;
			this._suggestion.set(undefined, undefined);
		} else if (this.suggested?.session !== session || this.suggested.chat !== chat || !extUriBiasedIgnorePathCase.isEqual(this.suggested.folder, folder)) {
			this.suggested = { session, chat, folder };
			this._suggestion.set({
				label: basename(folder),
				description: this.labelService.getUriLabel(folder),
				open: async () => { await this.commandService.executeCommand(OPEN_SESSION_IN_VSCODE_COMMAND_ID, { session, chat }); }
			}, undefined);
		}
	}
}
