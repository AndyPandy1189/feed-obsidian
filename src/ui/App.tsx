import * as React from 'react';
import { Notice, TFile } from 'obsidian';
import type FeedPlugin from '../main';
import { openFileRight } from '../main';
import { estimateReadingTimeMinutes, formatReadingTime } from '../services/htmlUtils';
import { saveArticleToVault } from '../services/noteExporter';
import { getActiveFeeds, getActiveFolders } from '../store/merge';
import {
	createEmptyArticleState,
	FeedArticle,
	FeedSubscription,
	SmartFilter,
	SortMode,
	ViewMode,
} from '../types';
import { AddFeedModal } from './AddFeedModal';
import { ArticleReader } from './ArticleReader';
import { EditFeedModal } from './EditFeedModal';
import { ScopeSelection, Sidebar } from './Sidebar';
import { formatRelativeTime, useFeedStore } from './useFeedStore';

const SMART_TAB_LABELS: Record<SmartFilter, string> = {
	all: 'All Articles',
	unread: 'Unread',
	read: 'Read',
	starred: 'Starred',
	saved: 'Saved Articles',
};

export const App: React.FC<{ plugin: FeedPlugin }> = ({ plugin }) => {
	const data = useFeedStore(plugin);

	const [activeTab, setActiveTab] = React.useState<SmartFilter>('unread');
	const [scope, setScope] = React.useState<ScopeSelection>({ kind: 'all' });
	const [searchQuery, setSearchQuery] = React.useState('');
	const [sortMode, setSortMode] = React.useState<SortMode>('newest');
	const [viewMode, setViewMode] = React.useState<ViewMode>(
		() => data.settings.defaultViewMode || 'cards'
	);

	const [sidebarVisibleDesktop, setSidebarVisibleDesktop] = React.useState(true);
	const [sidebarOpenMobile, setSidebarOpenMobile] = React.useState(false);

	const [isRefreshing, setIsRefreshing] = React.useState(false);
	const [addModalMode, setAddModalMode] = React.useState<'feed' | 'opml' | null>(null);
	const [editingFeed, setEditingFeed] = React.useState<FeedSubscription | null>(null);
	const [openArticleId, setOpenArticleId] = React.useState<string | null>(null);
	const [savingArticleId, setSavingArticleId] = React.useState<string | null>(null);

	const folders = React.useMemo(() => getActiveFolders(data), [data]);
	const feeds = React.useMemo(() => getActiveFeeds(data), [data]);

	const activeFeedIds = React.useMemo(() => new Set(feeds.map((f) => f.id)), [feeds]);

	const readingTimeById = React.useMemo(() => {
		const map: Record<string, string> = {};
		for (const article of Object.values(data.articles)) {
			const mins = estimateReadingTimeMinutes(article.contentHtml, article.summary);
			if (mins > 0) {
				map[article.id] = formatReadingTime(mins);
			}
		}
		return map;
	}, [data.articles]);

	const hasSavedNoteFile = React.useCallback(
		(notePath?: string): boolean => {
			if (!notePath) return false;
			return plugin.app.vault.getAbstractFileByPath(notePath) instanceof TFile;
		},
		[plugin]
	);

	// Compute unread / read / starred / saved badge counts
	const unreadCounts = React.useMemo(() => {
		const byFeed: Record<string, number> = {};
		const byFolder: Record<string, number> = {};
		let total = 0;
		let read = 0;
		let starred = 0;
		let saved = 0;

		for (const article of Object.values(data.articles)) {
			const state = data.articleStates[article.id] || createEmptyArticleState();
			if (state.starred) starred++;
			if (hasSavedNoteFile(state.savedNotePath)) saved++;

			if (!activeFeedIds.has(article.feedId)) continue;
			if (state.read) {
				read++;
			} else {
				total++;
				byFeed[article.feedId] = (byFeed[article.feedId] || 0) + 1;
				const feed = data.feeds[article.feedId];
				if (feed?.folderId) {
					byFolder[feed.folderId] = (byFolder[feed.folderId] || 0) + 1;
				}
			}
		}

		return { total, read, byFeed, byFolder, starred, saved };
	}, [data, activeFeedIds, hasSavedNoteFile]);

	// Filtered & sorted article list
	const processedArticles = React.useMemo(() => {
		const query = searchQuery.trim().toLowerCase();
		const list: FeedArticle[] = [];

		for (const article of Object.values(data.articles)) {
			const state = data.articleStates[article.id] || createEmptyArticleState();
			const feed = data.feeds[article.feedId];
			const isActiveFeed = activeFeedIds.has(article.feedId);

			// Smart filter tab
			if (activeTab === 'unread') {
				if (!isActiveFeed || state.read) continue;
			} else if (activeTab === 'read') {
				if (!isActiveFeed || !state.read) continue;
			} else if (activeTab === 'starred') {
				if (!state.starred) continue;
			} else if (activeTab === 'saved') {
				if (!hasSavedNoteFile(state.savedNotePath)) continue;
			} else {
				if (!isActiveFeed) continue;
			}

			// Scope filter (folder / specific feed)
			if (scope.kind === 'feed') {
				if (article.feedId !== scope.feedId) continue;
			} else if (scope.kind === 'folder') {
				if (!feed || feed.folderId !== scope.folderId) continue;
			}

			// Search query
			if (query) {
				const haystack = `${article.title} ${article.summary} ${feed?.title || ''} ${article.author || ''}`.toLowerCase();
				if (!haystack.includes(query)) continue;
			}

			list.push(article);
		}

		list.sort((a, b) => {
			if (sortMode === 'title') {
				return a.title.localeCompare(b.title);
			}
			const diff = (b.publishedAt || b.fetchedAt) - (a.publishedAt || a.fetchedAt);
			return sortMode === 'newest' ? diff : -diff;
		});

		return list;
	}, [data, activeFeedIds, activeTab, scope, searchQuery, sortMode]);

	const unreadInCurrentView = React.useMemo(
		() =>
			processedArticles.filter((a) => !(data.articleStates[a.id]?.read)),
		[processedArticles, data.articleStates]
	);

	const openArticleIndex = React.useMemo(() => {
		if (!openArticleId) return -1;
		return processedArticles.findIndex((a) => a.id === openArticleId);
	}, [openArticleId, processedArticles]);

	const openArticle = openArticleId ? data.articles[openArticleId] || null : null;

	const handleOpenArticle = (article: FeedArticle) => {
		setOpenArticleId(article.id);
		if (data.settings.markReadOnOpen) {
			const state = data.articleStates[article.id];
			if (!state?.read) {
				void plugin.store.setArticleRead(article.id, true);
			}
		}
	};

	const handleRefresh = async () => {
		if (isRefreshing) return;
		setIsRefreshing(true);
		try {
			if (scope.kind === 'feed') {
				await plugin.refreshSingleFeed(scope.feedId, true);
			} else {
				await plugin.refreshAllFeeds(true);
			}
		} finally {
			setIsRefreshing(false);
		}
	};

	const handleMarkViewAllRead = async () => {
		if (unreadInCurrentView.length === 0) return;
		const ids = unreadInCurrentView.map((a) => a.id);
		await plugin.store.markArticlesRead(ids, true);
		new Notice(`Marked ${ids.length} article${ids.length === 1 ? '' : 's'} as read.`);
	};

	const handleQuickSaveNote = async (e: React.MouseEvent, article: FeedArticle) => {
		e.stopPropagation();
		if (savingArticleId) return;
		setSavingArticleId(article.id);
		try {
			const state = data.articleStates[article.id];
			if (state?.savedNotePath) {
				const existing = plugin.app.vault.getAbstractFileByPath(state.savedNotePath);
				if (existing instanceof TFile) {
					await openFileRight(plugin, existing);
					return;
				}
			}
			const file = await saveArticleToVault(plugin, article);
			new Notice(`Saved note: ${file.path}`);
			if (data.settings.openSavedNote) {
				await openFileRight(plugin, file);
			}
		} catch (err) {
			console.error('[Feed] Failed saving article:', err);
			new Notice('Failed to save article note.');
		} finally {
			setSavingArticleId(null);
		}
	};

	const scopeTitle = React.useMemo(() => {
		if (scope.kind === 'feed') {
			return data.feeds[scope.feedId]?.title || 'Feed';
		}
		if (scope.kind === 'folder') {
			return data.folders[scope.folderId]?.name || 'Folder';
		}
		return null;
	}, [scope, data.feeds, data.folders]);

	const scopeSelectValue =
		scope.kind === 'all'
			? 'all'
			: scope.kind === 'folder'
				? `folder:${scope.folderId}`
				: `feed:${scope.feedId}`;

	const handleScopeDropdownChange = (val: string) => {
		if (val === 'all') {
			setScope({ kind: 'all' });
		} else if (val.startsWith('folder:')) {
			setScope({ kind: 'folder', folderId: val.slice(7) });
		} else if (val.startsWith('feed:')) {
			setScope({ kind: 'feed', feedId: val.slice(5) });
		}
	};

	const renderArticleCard = (article: FeedArticle) => {
		const feed = data.feeds[article.feedId];
		const state = data.articleStates[article.id] || createEmptyArticleState();
		const isUnread = !state.read;
		const isSaved = hasSavedNoteFile(state.savedNotePath);

		return (
			<div
				key={article.id}
				className={`feed-card ${isUnread ? 'is-unread' : 'is-read'}`}
				onClick={() => handleOpenArticle(article)}
			>
				<div className="feed-card-media-wrap">
					{article.imageUrl ? (
						<img
							src={article.imageUrl}
							alt={article.title}
							className="feed-card-image"
							loading="lazy"
							onError={(e) => {
								e.currentTarget.classList.add('feed-is-hidden');
							}}
						/>
					) : (
						<div className="feed-card-image-placeholder">
							{feed?.faviconUrl ? (
								<img
									src={feed.faviconUrl}
									alt=""
									className="feed-placeholder-favicon"
									onError={(e) => {
										e.currentTarget.classList.add('feed-is-hidden');
									}}
								/>
							) : (
								<span className="feed-placeholder-glyph">◈</span>
							)}
							<span className="feed-placeholder-source">{feed?.title || 'RSS'}</span>
						</div>
					)}

					<button
						type="button"
						className={`feed-card-overlay-btn feed-card-read-btn ${isUnread ? 'is-unread' : ''}`}
						title={isUnread ? 'Mark as Read' : 'Mark as Unread'}
						onClick={(e) => {
							e.stopPropagation();
							void plugin.store.setArticleRead(article.id, isUnread);
						}}
					>
						{isUnread ? '●' : '✓'}
					</button>

					<button
						type="button"
						className={`feed-card-overlay-btn feed-card-star-btn ${state.starred ? 'is-starred' : ''}`}
						title={state.starred ? 'Remove Star' : 'Star Article'}
						onClick={(e) => {
							e.stopPropagation();
							void plugin.store.toggleArticleStarred(article.id);
						}}
					>
						{state.starred ? '★' : '☆'}
					</button>

					{isUnread && <div className="feed-card-unread-strip" />}
				</div>

				<div className="feed-card-content">
					<div className="feed-card-meta">
						{feed?.faviconUrl && (
							<img
								src={feed.faviconUrl}
								alt=""
								className="feed-favicon-sm"
								onError={(e) => {
									e.currentTarget.classList.add('feed-is-hidden');
								}}
							/>
						)}
						<span className="feed-card-source">{feed?.title || 'RSS Feed'}</span>
						<span className="feed-dot-sep">·</span>
						<span className="feed-card-time">
							{formatRelativeTime(article.publishedAt || article.fetchedAt)}
						</span>
						{readingTimeById[article.id] && (
							<>
								<span className="feed-dot-sep">·</span>
								<span className="feed-card-time">{readingTimeById[article.id]}</span>
							</>
						)}
					</div>

					<div className="feed-card-title">{article.title}</div>
					{article.summary && <div className="feed-card-summary">{article.summary}</div>}

					<div className="feed-card-footer">
						<button
							type="button"
							className={`feed-status-pill ${isUnread ? 'status-unread' : 'status-read'}`}
							onClick={(e) => {
								e.stopPropagation();
								void plugin.store.setArticleRead(article.id, isUnread);
							}}
						>
							{isUnread ? 'Unread' : 'Read'}
						</button>

						<div className="feed-card-footer-actions">
							<button
								type="button"
								className={`feed-mini-pill-btn ${isSaved ? 'is-saved' : ''}`}
								onClick={(e) => void handleQuickSaveNote(e, article)}
								disabled={savingArticleId === article.id}
								title={isSaved ? `Open ${state.savedNotePath}` : 'Save as Markdown note'}
							>
								{savingArticleId === article.id
									? '…'
									: isSaved
										? 'Note'
										: 'Save'}
							</button>
							{article.link && (
								<a
									href={article.link}
									target="_blank"
									rel="noopener noreferrer"
									className="feed-mini-circle-btn"
									onClick={(e) => e.stopPropagation()}
									title="Open original link"
									aria-label="Open original link"
								>
									<svg
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
										strokeLinecap="round"
										strokeLinejoin="round"
										width="13"
										height="13"
										aria-hidden="true"
									>
										<path d="M15 3h6v6" />
										<path d="M10 14 21 3" />
										<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
									</svg>
								</a>
							)}
						</div>
					</div>
				</div>
			</div>
		);
	};

	const renderArticleListRow = (article: FeedArticle) => {
		const feed = data.feeds[article.feedId];
		const state = data.articleStates[article.id] || createEmptyArticleState();
		const isUnread = !state.read;
		const isSaved = hasSavedNoteFile(state.savedNotePath);

		return (
			<div
				key={article.id}
				className={`feed-list-row ${isUnread ? 'is-unread' : 'is-read'}`}
				onClick={() => handleOpenArticle(article)}
			>
				<button
					type="button"
					className={`feed-list-unread-dot ${isUnread ? 'is-unread' : ''}`}
					title={isUnread ? 'Mark as Read' : 'Mark as Unread'}
					onClick={(e) => {
						e.stopPropagation();
						void plugin.store.setArticleRead(article.id, isUnread);
					}}
				/>

				<div className="feed-list-main">
					<div className="feed-list-meta">
						{feed?.faviconUrl && (
							<img
								src={feed.faviconUrl}
								alt=""
								className="feed-favicon-sm"
								onError={(e) => {
									e.currentTarget.classList.add('feed-is-hidden');
								}}
							/>
						)}
						<span className="feed-card-source">{feed?.title || 'RSS Feed'}</span>
						<span className="feed-dot-sep">·</span>
						<span>{formatRelativeTime(article.publishedAt || article.fetchedAt)}</span>
						{readingTimeById[article.id] && (
							<>
								<span className="feed-dot-sep">·</span>
								<span>{readingTimeById[article.id]}</span>
							</>
						)}
						{article.author && (
							<>
								<span className="feed-dot-sep hide-on-mobile">·</span>
								<span className="hide-on-mobile">{article.author}</span>
							</>
						)}
					</div>
					<div className="feed-list-title">{article.title}</div>
					{article.summary && <div className="feed-list-summary">{article.summary}</div>}
				</div>

				{article.imageUrl && (
					<img
						src={article.imageUrl}
						alt=""
						className="feed-list-thumb"
						loading="lazy"
						onError={(e) => {
							e.currentTarget.classList.add('feed-is-hidden');
						}}
					/>
				)}

				<div className="feed-list-actions" onClick={(e) => e.stopPropagation()}>
					<button
						type="button"
						className={`feed-mini-circle-btn ${state.starred ? 'is-starred' : ''}`}
						title={state.starred ? 'Unstar' : 'Star'}
						onClick={() => void plugin.store.toggleArticleStarred(article.id)}
					>
						{state.starred ? '★' : '☆'}
					</button>
					<button
						type="button"
						className={`feed-mini-pill-btn ${isSaved ? 'is-saved' : ''}`}
						onClick={(e) => void handleQuickSaveNote(e, article)}
						disabled={savingArticleId === article.id}
						title={isSaved ? `Open ${state.savedNotePath}` : 'Save as Markdown note'}
					>
						{isSaved ? 'Note' : 'Save'}
					</button>
				</div>
			</div>
		);
	};

	const renderEmptyState = () => {
		if (feeds.length === 0) {
			return (
				<div className="feed-empty-state">
					<div className="feed-empty-icon">◈</div>
					<h3>Welcome to Feed</h3>
					<p>
						Subscribe to RSS, Atom, or JSON feeds — all subscriptions, folders, articles, and
						read states sync across your devices via Obsidian Sync.
					</p>
					<div className="feed-empty-actions">
						<button
							type="button"
							className="feed-btn-primary"
							onClick={() => setAddModalMode('feed')}
						>
							+ Add RSS Feed
						</button>
						<button
							type="button"
							className="feed-btn-secondary"
							onClick={() => setAddModalMode('opml')}
						>
							Import OPML
						</button>
					</div>
				</div>
			);
		}

		return (
			<div className="feed-empty-state">
				<div className="feed-empty-icon">✓</div>
				<h3>
					{activeTab === 'unread'
						? 'All caught up!'
						: activeTab === 'read'
							? 'No read articles yet'
							: activeTab === 'starred'
								? 'No starred articles'
								: activeTab === 'saved'
									? 'No saved articles yet'
									: 'No articles match your filter'}
				</h3>
				<p>
					{searchQuery
						? 'Try clearing your search query or switching folders.'
						: activeTab === 'unread'
							? 'Everything in this view has been read.'
							: 'Refresh your feeds or switch views to see more articles.'}
				</p>
			</div>
		);
	};

	return (
		<div className="feed-app">
			{/* Top Material 3 Header — sibling of Shelf's .shelf-header */}
			<header className="feed-header">
				<button
					type="button"
					className="feed-icon-button feed-menu-btn"
					onClick={() => {
						if (window.innerWidth <= 768) {
							setSidebarOpenMobile((v) => !v);
						} else {
							setSidebarVisibleDesktop((v) => !v);
						}
					}}
					title="Toggle Feeds Sidebar"
					aria-label="Toggle Feeds Sidebar"
				>
					☰
				</button>

				<div className="feed-header-title">
					{scopeTitle || SMART_TAB_LABELS[activeTab]}
				</div>

				<div className="feed-header-spacer" />

				<button
					type="button"
					className="feed-fab feed-fab-secondary"
					onClick={() => void handleRefresh()}
					disabled={isRefreshing}
					title={scope.kind === 'feed' ? 'Refresh Selected Feed' : 'Refresh All Feeds'}
				>
					<span className={isRefreshing ? 'feed-spin' : ''}>↻</span>
					<span className="hide-on-mobile">
						{isRefreshing ? 'Refreshing...' : 'Refresh'}
					</span>
				</button>

				<button
					type="button"
					className="feed-fab"
					onClick={() => setAddModalMode('feed')}
					title="Add RSS Feed"
				>
					<span>+</span>
					<span className="hide-on-mobile">Add Feed</span>
				</button>
			</header>

			{/* Action Bar — sibling of Shelf's .shelf-action-bar */}
			<div className="feed-action-bar">
				<div className="feed-action-group feed-action-search">
					<input
						type="text"
						className="feed-search-input"
						placeholder="Search articles..."
						value={searchQuery}
						onChange={(e) => setSearchQuery(e.target.value)}
					/>
					{searchQuery && (
						<button
							type="button"
							className="feed-clear-search-btn"
							onClick={() => setSearchQuery('')}
							title="Clear search"
						>
							×
						</button>
					)}
				</div>

				<div className="feed-action-group feed-action-controls">
					<select
						value={scopeSelectValue}
						onChange={(e) => handleScopeDropdownChange(e.target.value)}
						title="Filter by Folder or Feed"
						aria-label="Filter by Folder or Feed"
					>
						<option value="all">All Subscriptions</option>
						{folders.length > 0 && (
							<optgroup label="Folders">
								{folders.map((folder) => (
									<option key={folder.id} value={`folder:${folder.id}`}>
										📁 {folder.name}
									</option>
								))}
							</optgroup>
						)}
						{feeds.length > 0 && (
							<optgroup label="Feeds">
								{feeds.map((feed) => (
									<option key={feed.id} value={`feed:${feed.id}`}>
										{feed.title}
									</option>
								))}
							</optgroup>
						)}
					</select>

					<select
						value={sortMode}
						onChange={(e) => setSortMode(e.target.value as SortMode)}
						title="Sort articles"
						aria-label="Sort articles"
					>
						<option value="newest">Newest first</option>
						<option value="oldest">Oldest first</option>
						<option value="title">Title A–Z</option>
					</select>

					<div className="feed-view-toggles" role="group" aria-label="Layout mode">
						<button
							type="button"
							className={viewMode === 'cards' ? 'active' : ''}
							onClick={() => setViewMode('cards')}
							title="Card Grid"
						>
							⊞
						</button>
						<button
							type="button"
							className={viewMode === 'list' ? 'active' : ''}
							onClick={() => setViewMode('list')}
							title="Compact List"
						>
							☰
						</button>
					</div>

					{unreadInCurrentView.length > 0 && (
						<button
							type="button"
							className="feed-mark-all-btn"
							onClick={() => void handleMarkViewAllRead()}
							title="Mark all visible articles as read"
						>
							✓ <span className="hide-on-mobile">Mark Read ({unreadInCurrentView.length})</span>
						</button>
					)}
				</div>
			</div>

			{/* Main Split Workspace: Collapsible Sidebar + Article Feed */}
			<div className={`feed-workspace ${sidebarVisibleDesktop ? '' : 'is-sidebar-hidden'}`}>
				<Sidebar
					plugin={plugin}
					folders={folders}
					feeds={feeds}
					activeTab={activeTab}
					scope={scope}
					unreadCounts={unreadCounts}
					isOpenMobile={sidebarOpenMobile}
					onSelectTab={setActiveTab}
					onSelectScope={setScope}
					onEditFeed={setEditingFeed}
					onOpenOpml={() => setAddModalMode('opml')}
					onCloseMobile={() => setSidebarOpenMobile(false)}
				/>

				<main className="feed-content-pane">
					{scopeTitle && (
						<div className="feed-scope-banner">
							<div className="feed-scope-banner-left">
								<h2>{scopeTitle}</h2>
								<span className="feed-scope-count">
									{processedArticles.length} article{processedArticles.length === 1 ? '' : 's'}
								</span>
							</div>
							<div className="feed-scope-banner-right">
								{scope.kind === 'feed' && data.feeds[scope.feedId] && (
									<button
										type="button"
										className="feed-btn-secondary feed-btn-sm"
										onClick={() => setEditingFeed(data.feeds[scope.feedId])}
									>
										Edit Feed
									</button>
								)}
								<button
									type="button"
									className="feed-btn-secondary feed-btn-sm"
									onClick={() => setScope({ kind: 'all' })}
								>
									Show All
								</button>
							</div>
						</div>
					)}

					{processedArticles.length === 0 ? (
						renderEmptyState()
					) : viewMode === 'cards' ? (
						<div className="feed-gallery">
							{processedArticles.map((article) => renderArticleCard(article))}
						</div>
					) : (
						<div className="feed-list">
							{processedArticles.map((article) => renderArticleListRow(article))}
						</div>
					)}
				</main>
			</div>

			{/* Distraction-free Reader Sheet */}
			{openArticle && (
				<ArticleReader
					plugin={plugin}
					article={openArticle}
					feed={data.feeds[openArticle.feedId]}
					state={data.articleStates[openArticle.id] || createEmptyArticleState()}
					hasPrev={openArticleIndex > 0}
					hasNext={openArticleIndex >= 0 && openArticleIndex < processedArticles.length - 1}
					onPrev={() => {
						if (openArticleIndex > 0) {
							handleOpenArticle(processedArticles[openArticleIndex - 1]);
						}
					}}
					onNext={() => {
						if (openArticleIndex >= 0 && openArticleIndex < processedArticles.length - 1) {
							handleOpenArticle(processedArticles[openArticleIndex + 1]);
						}
					}}
					onClose={() => setOpenArticleId(null)}
				/>
			)}

			{/* Add Feed / OPML Modal */}
			{addModalMode && (
				<AddFeedModal
					plugin={plugin}
					folders={folders}
					defaultFolderId={scope.kind === 'folder' ? scope.folderId : null}
					defaultMode={addModalMode}
					onClose={() => setAddModalMode(null)}
				/>
			)}

			{/* Edit Feed Modal */}
			{editingFeed && (
				<EditFeedModal
					plugin={plugin}
					feed={editingFeed}
					folders={folders}
					onClose={() => setEditingFeed(null)}
					onDeleted={(deletedId) => {
						if (scope.kind === 'feed' && scope.feedId === deletedId) {
							setScope({ kind: 'all' });
						}
					}}
				/>
			)}
		</div>
	);
};
