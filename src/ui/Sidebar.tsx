import * as React from 'react';
import { Notice } from 'obsidian';
import type FeedPlugin from '../main';
import { FeedFolder, FeedSubscription, SmartFilter } from '../types';
import { formatRelativeTime } from './useFeedStore';

export type ScopeSelection =
	| { kind: 'all' }
	| { kind: 'folder'; folderId: string }
	| { kind: 'feed'; feedId: string };

interface SidebarProps {
	plugin: FeedPlugin;
	folders: FeedFolder[];
	feeds: FeedSubscription[];
	activeTab: SmartFilter;
	scope: ScopeSelection;
	unreadCounts: {
		total: number;
		read: number;
		byFeed: Record<string, number>;
		byFolder: Record<string, number>;
		starred: number;
		saved: number;
	};
	isOpenMobile: boolean;
	onSelectTab: (tab: SmartFilter) => void;
	onSelectScope: (scope: ScopeSelection) => void;
	onEditFeed: (feed: FeedSubscription) => void;
	onOpenOpml: () => void;
	onCloseMobile: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
	plugin,
	folders,
	feeds,
	activeTab,
	scope,
	unreadCounts,
	isOpenMobile,
	onSelectTab,
	onSelectScope,
	onEditFeed,
	onOpenOpml,
	onCloseMobile,
}) => {
	const [addingFolder, setAddingFolder] = React.useState(false);
	const [newFolderName, setNewFolderName] = React.useState('');
	const [renamingFolderId, setRenamingFolderId] = React.useState<string | null>(null);
	const [renameValue, setRenameValue] = React.useState('');
	const [, setNowTick] = React.useState(0);

	React.useEffect(() => {
		const id = window.setInterval(() => setNowTick((t) => t + 1), 30_000);
		return () => window.clearInterval(id);
	}, []);

	const lastRefreshedAt = React.useMemo(
		() => feeds.reduce((max, f) => Math.max(max, f.lastFetchedAt || 0), 0),
		[feeds]
	);

	const feedsByFolder = React.useMemo(() => {
		const map = new Map<string | null, FeedSubscription[]>();
		for (const feed of feeds) {
			const key = feed.folderId || null;
			const list = map.get(key) || [];
			list.push(feed);
			map.set(key, list);
		}
		return map;
	}, [feeds]);

	const handleCreateFolder = async (e: React.FormEvent) => {
		e.preventDefault();
		const name = newFolderName.trim();
		if (!name) return;
		await plugin.store.createFolder(name);
		setNewFolderName('');
		setAddingFolder(false);
		new Notice(`Created folder "${name}".`);
	};

	const handleRenameFolder = async (e: React.FormEvent, folderId: string) => {
		e.preventDefault();
		const trimmed = renameValue.trim();
		if (trimmed) {
			await plugin.store.renameFolder(folderId, trimmed);
		}
		setRenamingFolderId(null);
		setRenameValue('');
	};

	const handleDeleteFolder = async (folder: FeedFolder) => {
		await plugin.store.deleteFolder(folder.id);
		if (scope.kind === 'folder' && scope.folderId === folder.id) {
			onSelectScope({ kind: 'all' });
		}
		new Notice(`Removed folder "${folder.name}". Feeds moved to Uncategorized.`);
	};

	const selectAndClose = (nextScope: ScopeSelection) => {
		onSelectScope(nextScope);
		onCloseMobile();
	};

	const renderFeedRow = (feed: FeedSubscription, indented: boolean) => {
		const isSelected = scope.kind === 'feed' && scope.feedId === feed.id;
		const unread = unreadCounts.byFeed[feed.id] || 0;

		return (
			<div
				key={feed.id}
				className={`feed-nav-item ${indented ? 'is-indented' : ''} ${isSelected ? 'active' : ''}`}
				onClick={() => selectAndClose({ kind: 'feed', feedId: feed.id })}
				title={feed.lastError ? `${feed.title} — Error: ${feed.lastError}` : feed.title}
			>
				<div className="feed-nav-item-main">
					{feed.faviconUrl ? (
						<img
							src={feed.faviconUrl}
							alt=""
							className="feed-favicon"
							onError={(e) => {
								(e.currentTarget as HTMLImageElement).style.display = 'none';
							}}
						/>
					) : (
						<span className="feed-favicon-fallback">◈</span>
					)}
					<span className="feed-nav-label">{feed.title}</span>
					{feed.lastError && <span className="feed-error-dot" title={`Fetch error: ${feed.lastError}`} />}
				</div>
				<div className="feed-nav-item-right">
					{unread > 0 && <span className="feed-count-badge">{unread}</span>}
					<button
						type="button"
						className="feed-nav-action-btn"
						title={`Edit "${feed.title}"`}
						onClick={(e) => {
							e.stopPropagation();
							onEditFeed(feed);
						}}
					>
						⋯
					</button>
				</div>
			</div>
		);
	};

	const uncategorizedFeeds = feedsByFolder.get(null) || [];

	return (
		<>
			{isOpenMobile && <div className="feed-sidebar-backdrop" onClick={onCloseMobile} />}
			<aside className={`feed-sidebar ${isOpenMobile ? 'is-mobile-open' : ''}`}>
				<div className="feed-sidebar-mobile-header">
					<span>Subscriptions</span>
					<button type="button" className="feed-close-btn" onClick={onCloseMobile} aria-label="Close">
						&times;
					</button>
				</div>

				<div className="feed-sidebar-scroll">
					<div className="feed-sidebar-section">
						<div className="feed-sidebar-section-title">Library</div>
						<div
							className={`feed-nav-item ${scope.kind === 'all' && activeTab === 'all' ? 'active' : ''}`}
							onClick={() => {
								onSelectTab('all');
								selectAndClose({ kind: 'all' });
							}}
						>
							<div className="feed-nav-item-main">
								<span className="feed-nav-icon">◎</span>
								<span className="feed-nav-label">All Articles</span>
							</div>
							{unreadCounts.total > 0 && <span className="feed-count-badge">{unreadCounts.total}</span>}
						</div>

						<div
							className={`feed-nav-item ${scope.kind === 'all' && activeTab === 'unread' ? 'active' : ''}`}
							onClick={() => {
								onSelectTab('unread');
								selectAndClose({ kind: 'all' });
							}}
						>
							<div className="feed-nav-item-main">
								<span className="feed-nav-icon">●</span>
								<span className="feed-nav-label">Unread</span>
							</div>
							{unreadCounts.total > 0 && <span className="feed-count-badge">{unreadCounts.total}</span>}
						</div>

						<div
							className={`feed-nav-item ${scope.kind === 'all' && activeTab === 'read' ? 'active' : ''}`}
							onClick={() => {
								onSelectTab('read');
								selectAndClose({ kind: 'all' });
							}}
						>
							<div className="feed-nav-item-main">
								<span className="feed-nav-icon">✓</span>
								<span className="feed-nav-label">Read</span>
							</div>
							{unreadCounts.read > 0 && (
								<span className="feed-count-badge is-muted">{unreadCounts.read}</span>
							)}
						</div>

						<div
							className={`feed-nav-item ${scope.kind === 'all' && activeTab === 'starred' ? 'active' : ''}`}
							onClick={() => {
								onSelectTab('starred');
								selectAndClose({ kind: 'all' });
							}}
						>
							<div className="feed-nav-item-main">
								<span className="feed-nav-icon">★</span>
								<span className="feed-nav-label">Starred</span>
							</div>
							{unreadCounts.starred > 0 && (
								<span className="feed-count-badge is-muted">{unreadCounts.starred}</span>
							)}
						</div>

						<div
							className={`feed-nav-item ${scope.kind === 'all' && activeTab === 'saved' ? 'active' : ''}`}
							onClick={() => {
								onSelectTab('saved');
								selectAndClose({ kind: 'all' });
							}}
						>
							<div className="feed-nav-item-main">
								<span className="feed-nav-icon">
									<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14" aria-hidden="true">
										<path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
									</svg>
								</span>
								<span className="feed-nav-label">Saved Articles</span>
							</div>
							{unreadCounts.saved > 0 && (
								<span className="feed-count-badge is-muted">{unreadCounts.saved}</span>
							)}
						</div>
					</div>

					<div className="feed-sidebar-section">
						<div className="feed-sidebar-section-header">
							<span className="feed-sidebar-section-title">Folders & Feeds</span>
							<button
								type="button"
								className="feed-sidebar-plus-btn"
								title={addingFolder ? 'Cancel new folder' : 'New Folder'}
								onClick={() => {
									setAddingFolder((v) => !v);
									setNewFolderName('');
								}}
							>
								+
							</button>
						</div>

						{addingFolder && (
							<form className="feed-inline-folder-form" onSubmit={(e) => void handleCreateFolder(e)}>
								<input
									type="text"
									placeholder="Folder name..."
									value={newFolderName}
									onChange={(e) => setNewFolderName(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === 'Escape') {
											setAddingFolder(false);
											setNewFolderName('');
										}
									}}
									autoFocus
								/>
								<button type="submit" title="Create folder">
									✓
								</button>
								<button
									type="button"
									className="feed-inline-folder-cancel"
									title="Cancel (Esc)"
									aria-label="Cancel creating folder"
									onClick={() => {
										setAddingFolder(false);
										setNewFolderName('');
									}}
								>
									×
								</button>
							</form>
						)}

						{folders.map((folder) => {
							const folderFeeds = feedsByFolder.get(folder.id) || [];
							const isSelected = scope.kind === 'folder' && scope.folderId === folder.id;
							const folderUnread = unreadCounts.byFolder[folder.id] || 0;

							return (
								<div key={folder.id} className="feed-folder-group">
									{renamingFolderId === folder.id ? (
										<form
											className="feed-inline-folder-form"
											onSubmit={(e) => void handleRenameFolder(e, folder.id)}
										>
											<input
												type="text"
												value={renameValue}
												onChange={(e) => setRenameValue(e.target.value)}
												onKeyDown={(e) => {
													if (e.key === 'Escape') {
														setRenamingFolderId(null);
														setRenameValue('');
													}
												}}
												autoFocus
											/>
											<button type="submit" title="Save name">
												✓
											</button>
											<button
												type="button"
												className="feed-inline-folder-cancel"
												title="Cancel (Esc)"
												aria-label="Cancel renaming folder"
												onClick={() => {
													setRenamingFolderId(null);
													setRenameValue('');
												}}
											>
												×
											</button>
										</form>
									) : (
										<div
											className={`feed-nav-item feed-folder-row ${isSelected ? 'active' : ''}`}
											onClick={() => selectAndClose({ kind: 'folder', folderId: folder.id })}
										>
											<div className="feed-nav-item-main">
												<button
													type="button"
													className="feed-folder-chevron"
													onClick={(e) => {
														e.stopPropagation();
														void plugin.store.toggleFolderCollapsed(folder.id);
													}}
													title={folder.collapsed ? 'Expand folder' : 'Collapse folder'}
												>
													{folder.collapsed ? '▸' : '▾'}
												</button>
												<span className="feed-nav-label feed-folder-label">{folder.name}</span>
											</div>
											<div className="feed-nav-item-right">
												{folderUnread > 0 && <span className="feed-count-badge">{folderUnread}</span>}
												<button
													type="button"
													className="feed-nav-action-btn"
													title="Rename folder"
													onClick={(e) => {
														e.stopPropagation();
														setRenamingFolderId(folder.id);
														setRenameValue(folder.name);
													}}
												>
													✎
												</button>
												<button
													type="button"
													className="feed-nav-action-btn"
													title="Delete folder"
													onClick={(e) => {
														e.stopPropagation();
														void handleDeleteFolder(folder);
													}}
												>
													×
												</button>
											</div>
										</div>
									)}

									{!folder.collapsed && folderFeeds.map((feed) => renderFeedRow(feed, true))}
								</div>
							);
						})}

						{uncategorizedFeeds.length > 0 && (
							<div className="feed-folder-group">
								{folders.length > 0 && (
									<div className="feed-sidebar-sublabel">Uncategorized</div>
								)}
								{uncategorizedFeeds.map((feed) => renderFeedRow(feed, false))}
							</div>
						)}

						{feeds.length === 0 && (
							<div className="feed-sidebar-empty">
								No feeds yet. Click <strong>+ Add Feed</strong> to subscribe.
							</div>
						)}
					</div>
				</div>

				<div className="feed-sidebar-footer">
					<button
						type="button"
						className="feed-sidebar-footer-btn"
						onClick={() => {
							onOpenOpml();
							onCloseMobile();
						}}
					>
						⇅ Import / Export OPML
					</button>
					<div
						className="feed-sync-pill"
						title={
							lastRefreshedAt > 0
								? `Last refreshed ${new Date(lastRefreshedAt).toLocaleString()}`
								: 'No feeds refreshed yet'
						}
					>
						<span className="feed-sync-dot" />
						<span>
							{lastRefreshedAt > 0
								? `Last refresh: ${formatRelativeTime(lastRefreshedAt)}`
								: 'Not refreshed yet'}
						</span>
					</div>
				</div>
			</aside>
		</>
	);
};
