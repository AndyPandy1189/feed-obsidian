import { ItemView, WorkspaceLeaf } from 'obsidian';
import * as React from 'react';
import { createRoot, Root } from 'react-dom/client';
import type FeedPlugin from './main';
import { App as ReactApp } from './ui/App';

export const VIEW_TYPE_FEED = 'feed-view';

export class FeedView extends ItemView {
	plugin: FeedPlugin;
	root: Root | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: FeedPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_FEED;
	}

	getDisplayText(): string {
		return 'Feed';
	}

	getIcon(): string {
		return 'rss';
	}

	async onOpen(): Promise<void> {
		const container = this.containerEl.children[1];
		container.empty();
		container.addClass('feed-view-container');

		this.root = createRoot(container);
		this.root.render(React.createElement(ReactApp, { plugin: this.plugin }));
	}

	async onClose(): Promise<void> {
		if (this.root) {
			this.root.unmount();
			this.root = null;
		}
	}
}
