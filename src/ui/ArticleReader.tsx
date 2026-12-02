import * as React from 'react';
import { Notice, TFile } from 'obsidian';
import type FeedPlugin from '../main';
import { openFileRight } from '../main';
import { estimateReadingTimeMinutes, formatReadingTime } from '../services/htmlUtils';
import { saveArticleToVault } from '../services/noteExporter';
import {
	getClickedOffsetInBlock,
	parseArticleForReading,
	renderHighlightedText,
	renderParsedArticleToReact,
} from '../services/renderHtmlToReact';
import {
	buildSpeechChunksFromBlocks,
	findChunkIndexForBlock,
	TtsHighlightState,
} from '../services/tts';
import type { CachedTtsAudioRecord } from '../store/ArticleCache';
import { ArticleUserState, FeedArticle, FeedSubscription } from '../types';
import { TtsJumpRequest, TtsPlayer } from './TtsPlayer';
import { formatRelativeTime } from './useFeedStore';

interface ArticleReaderProps {
	plugin: FeedPlugin;
	article: FeedArticle;
	feed?: FeedSubscription;
	state: ArticleUserState;
	hasPrev: boolean;
	hasNext: boolean;
	onPrev: () => void;
	onNext: () => void;
	onClose: () => void;
}

const STORAGE_KEY_WIDTH = 'feed-reader-width-px';
const STORAGE_KEY_FULL = 'feed-reader-full-width';
const DEFAULT_READER_WIDTH = 820;
const MIN_READER_WIDTH = 420;

function loadStoredWidth(): number {
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY_WIDTH);
		const parsed = raw ? parseInt(raw, 10) : NaN;
		if (Number.isFinite(parsed) && parsed >= MIN_READER_WIDTH) {
			return parsed;
		}
	} catch {
		// Ignore storage access issues
	}
	return DEFAULT_READER_WIDTH;
}

function loadStoredFullWidth(): boolean {
	try {
		return window.localStorage.getItem(STORAGE_KEY_FULL) === 'true';
	} catch {
		return false;
	}
}

export const ArticleReader: React.FC<ArticleReaderProps> = ({
	plugin,
	article,
	feed,
	state,
	hasPrev,
	hasNext,
	onPrev,
	onNext,
	onClose,
}) => {
	const [fontSize, setFontSize] = React.useState<number>(16);
	const [savingNote, setSavingNote] = React.useState(false);
	const [copiedLink, setCopiedLink] = React.useState(false);
	const [showTtsPlayer, setShowTtsPlayer] = React.useState(false);
	const [isTtsPlaying, setIsTtsPlaying] = React.useState(false);
	const [ttsHighlight, setTtsHighlight] = React.useState<TtsHighlightState | null>(null);
	const [ttsJumpRequest, setTtsJumpRequest] = React.useState<TtsJumpRequest | null>(null);
	const jumpSeqRef = React.useRef<number>(0);
	const [sheetWidth, setSheetWidth] = React.useState<number>(loadStoredWidth);
	const [isFullWidth, setIsFullWidth] = React.useState<boolean>(loadStoredFullWidth);
	const [isResizing, setIsResizing] = React.useState(false);

	const backdropRef = React.useRef<HTMLDivElement | null>(null);
	const bodyRef = React.useRef<HTMLDivElement | null>(null);
	const widthRef = React.useRef<number>(sheetWidth);
	const copyTimerRef = React.useRef<number | null>(null);

	React.useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) {
				window.clearTimeout(copyTimerRef.current);
			}
		};
	}, []);

	React.useEffect(() => {
		setCopiedLink(false);
		setTtsJumpRequest(null);
	}, [article.id]);

	React.useEffect(() => {
		widthRef.current = sheetWidth;
	}, [sheetWidth]);

	const persistWidth = (width: number, full: boolean) => {
		try {
			window.localStorage.setItem(STORAGE_KEY_WIDTH, String(Math.round(width)));
			window.localStorage.setItem(STORAGE_KEY_FULL, full ? 'true' : 'false');
		} catch {
			// Ignore storage errors
		}
	};

	const handleToggleFullWidth = () => {
		setIsFullWidth((prev) => {
			const next = !prev;
			persistWidth(widthRef.current, next);
			return next;
		});
	};

	const handleResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
		e.preventDefault();
		e.stopPropagation();

		const backdrop = backdropRef.current;
		if (!backdrop) return;

		const rect = backdrop.getBoundingClientRect();
		setIsResizing(true);
		setIsFullWidth(false);

		const onPointerMove = (moveEvent: PointerEvent) => {
			const maxWidth = rect.width;
			const rawWidth = rect.right - moveEvent.clientX;
			const clamped = Math.max(MIN_READER_WIDTH, Math.min(maxWidth, Math.round(rawWidth)));
			widthRef.current = clamped;
			setSheetWidth(clamped);
		};

		const onPointerUp = () => {
			window.removeEventListener('pointermove', onPointerMove);
			window.removeEventListener('pointerup', onPointerUp);
			window.removeEventListener('pointercancel', onPointerUp);
			setIsResizing(false);

			const maxWidth = backdropRef.current?.getBoundingClientRect().width || rect.width;
			const snappedFull = maxWidth - widthRef.current <= 20;
			if (snappedFull) {
				setIsFullWidth(true);
				persistWidth(widthRef.current, true);
			} else {
				persistWidth(widthRef.current, false);
			}
		};

		window.addEventListener('pointermove', onPointerMove);
		window.addEventListener('pointerup', onPointerUp);
		window.addEventListener('pointercancel', onPointerUp);
	};

	React.useEffect(() => {
		if (bodyRef.current) {
			bodyRef.current.scrollTop = 0;
		}
	}, [article.id]);

	React.useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
			if (e.key === 'Escape') {
				onClose();
			} else if (e.key === 'ArrowLeft' && hasPrev) {
				onPrev();
			} else if (e.key === 'ArrowRight' && hasNext) {
				onNext();
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [onClose, onPrev, onNext, hasPrev, hasNext]);

	const isSaved = Boolean(
		state.savedNotePath &&
			plugin.app.vault.getAbstractFileByPath(state.savedNotePath) instanceof TFile
	);

	const handleCopyLink = async () => {
		if (!article.link) return;
		try {
			await navigator.clipboard.writeText(article.link);
			setCopiedLink(true);
			new Notice('Article link copied to clipboard.');
			if (copyTimerRef.current !== null) {
				window.clearTimeout(copyTimerRef.current);
			}
			copyTimerRef.current = window.setTimeout(() => {
				setCopiedLink(false);
				copyTimerRef.current = null;
			}, 1600);
		} catch (err) {
			console.error('[Feed] Copy link failed:', err);
			new Notice('Failed to copy link.');
		}
	};

	const settings = plugin.store.getSettings();
	const enableAiVoices = settings.enableAiVoices ?? true;
	const geminiApiKey = settings.geminiApiKey || '';
	const geminiTtsModel = settings.geminiTtsModel || 'gemini-2.5-flash-preview-tts';
	const geminiBriskPace = settings.geminiBriskPace ?? true;

	const getCachedTtsAudio = React.useCallback(
		(cacheKey: string) => plugin.store.getCachedTtsAudio(cacheKey),
		[plugin]
	);

	const putCachedTtsAudio = React.useCallback(
		(record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>) =>
			plugin.store.putCachedTtsAudio(record),
		[plugin]
	);

	const handleOpenFeedSettings = React.useCallback(() => {
		const appWithSetting = plugin.app as unknown as {
			setting?: { open: () => void; openTabById: (id: string) => void };
		};
		appWithSetting.setting?.open();
		appWithSetting.setting?.openTabById(plugin.manifest.id);
	}, [plugin]);

	const handleSaveOrOpenNote = async () => {
		setSavingNote(true);
		try {
			if (state.savedNotePath) {
				const existing = plugin.app.vault.getAbstractFileByPath(state.savedNotePath);
				if (existing instanceof TFile) {
					await openFileRight(plugin, existing);
					return;
				}
			}
			const file = await saveArticleToVault(plugin, article);
			new Notice(`Saved "${article.title}" to ${file.path}`);
			if (plugin.store.getSettings().openSavedNote) {
				await openFileRight(plugin, file);
			}
		} catch (err) {
			console.error('[Feed] Save note failed:', err);
			new Notice('Failed to save article to vault.');
		} finally {
			setSavingNote(false);
		}
	};

	const parsedArticle = React.useMemo(
		() => parseArticleForReading(article.title, article.contentHtml, article.summary),
		[article.title, article.contentHtml, article.summary]
	);

	const speechChunks = React.useMemo(
		() => buildSpeechChunksFromBlocks(parsedArticle.blocks),
		[parsedArticle.blocks]
	);

	const handleSelectTtsBlock = React.useCallback(
		(blockIndex: number, offsetInBlock?: number) => {
			const targetIdx = findChunkIndexForBlock(speechChunks, blockIndex, offsetInBlock);
			if (targetIdx < 0) return;
			jumpSeqRef.current += 1;
			setShowTtsPlayer(true);
			setTtsJumpRequest({ chunkIndex: targetIdx, seq: jumpSeqRef.current });
		},
		[speechChunks]
	);

	const renderedContent = React.useMemo(
		() =>
			renderParsedArticleToReact(parsedArticle, {
				baseUrl: article.link,
				ttsSelectable: showTtsPlayer,
				highlight: showTtsPlayer ? ttsHighlight : null,
				onSelectBlock: handleSelectTtsBlock,
			}),
		[parsedArticle, article.link, showTtsPlayer, ttsHighlight, handleSelectTtsBlock]
	);

	// Keep the currently spoken block smoothly scrolled into view
	const lastScrolledBlockRef = React.useRef<number>(-1);
	React.useEffect(() => {
		if (!showTtsPlayer || !isTtsPlaying || !ttsHighlight) {
			lastScrolledBlockRef.current = -1;
			return;
		}
		if (ttsHighlight.blockIndex === lastScrolledBlockRef.current) return;
		lastScrolledBlockRef.current = ttsHighlight.blockIndex;
		const container = bodyRef.current;
		if (!container) return;
		const el = container.querySelector(`[data-tts-block="${ttsHighlight.blockIndex}"]`);
		if (el instanceof HTMLElement) {
			el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
		}
	}, [showTtsPlayer, isTtsPlaying, ttsHighlight]);

	const readingTimeLabel = React.useMemo(
		() => formatReadingTime(estimateReadingTimeMinutes(article.contentHtml, article.summary)),
		[article.contentHtml, article.summary]
	);

	const contentHasHeroImage =
		article.imageUrl &&
		article.contentHtml &&
		article.contentHtml.includes(article.imageUrl);

	const publishedFormatted = article.publishedAt
		? new Date(article.publishedAt).toLocaleString(undefined, {
				year: 'numeric',
				month: 'short',
				day: 'numeric',
				hour: 'numeric',
				minute: '2-digit',
			})
		: '';

	return (
		<div
			ref={backdropRef}
			className={`feed-reader-backdrop ${isResizing ? 'is-resizing' : ''}`}
			onClick={onClose}
		>
			<div
				className={`feed-reader-sheet ${isFullWidth ? 'is-full-width' : ''}`}
				style={isFullWidth ? undefined : { width: `min(${sheetWidth}px, 100%)` }}
				onClick={(e) => e.stopPropagation()}
			>
				<div
					className="feed-reader-resize-handle"
					onPointerDown={handleResizeStart}
					onDoubleClick={handleToggleFullWidth}
					title="Drag to resize reader width (double-click to toggle full width)"
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize article reader width"
				/>

				<div className="feed-reader-toolbar">
					<div className="feed-reader-toolbar-left">
						<button className="feed-reader-back-btn" onClick={onClose} title="Back to Feed">
							← <span className="hide-on-mobile">Back</span>
						</button>
						<div className="feed-reader-nav-group">
							<button
								className="feed-icon-button"
								onClick={onPrev}
								disabled={!hasPrev}
								title="Previous article (Left arrow)"
							>
								‹
							</button>
							<button
								className="feed-icon-button"
								onClick={onNext}
								disabled={!hasNext}
								title="Next article (Right arrow)"
							>
								›
							</button>
						</div>
					</div>

					<div className="feed-reader-toolbar-right">
						<button
							className="feed-icon-button hide-on-mobile"
							onClick={handleToggleFullWidth}
							title={isFullWidth ? 'Restore custom width' : 'Expand to full width'}
						>
							{isFullWidth ? '⤡' : '⤢'}
						</button>
						<button
							className="feed-icon-button hide-on-mobile"
							onClick={() => setFontSize((s) => Math.max(13, s - 1))}
							title="Smaller text"
						>
							A-
						</button>
						<button
							className="feed-icon-button hide-on-mobile"
							onClick={() => setFontSize((s) => Math.min(22, s + 1))}
							title="Larger text"
						>
							A+
						</button>

						<button
							className={`feed-pill-btn ${state.read ? 'is-active-muted' : 'is-unread'}`}
							onClick={() => void plugin.store.setArticleRead(article.id, !state.read)}
							title={state.read ? 'Mark as Unread' : 'Mark as Read'}
						>
							{state.read ? '✓ Read' : '● Unread'}
						</button>

						<button
							className={`feed-icon-button ${state.starred ? 'is-starred' : ''}`}
							onClick={() => void plugin.store.toggleArticleStarred(article.id)}
							title={state.starred ? 'Remove Star' : 'Star Article'}
						>
							{state.starred ? '★' : '☆'}
						</button>

						<button
							className={`feed-pill-btn ${isSaved ? 'is-saved' : ''}`}
							onClick={() => void handleSaveOrOpenNote()}
							disabled={savingNote}
							title={isSaved ? `Open ${state.savedNotePath}` : 'Save article as Markdown note'}
						>
							{savingNote ? 'Saving…' : isSaved ? 'Open Note' : 'Save Note'}
						</button>

						<button
							type="button"
							className={`feed-icon-button ${showTtsPlayer || isTtsPlaying ? 'is-speaking' : ''}`}
							onClick={() => {
								setShowTtsPlayer((v) => {
									if (v) {
										setTtsHighlight(null);
										setIsTtsPlaying(false);
										setTtsJumpRequest(null);
									}
									return !v;
								});
							}}
							title={showTtsPlayer ? 'Close audio reader' : 'Listen to article'}
							aria-label={showTtsPlayer ? 'Close audio reader' : 'Listen to article'}
						>
							<svg
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
								width="15"
								height="15"
								aria-hidden="true"
							>
								<path d="M2 10v3" />
								<path d="M6 6v11" />
								<path d="M10 3v18" />
								<path d="M14 8v7" />
								<path d="M18 5v13" />
								<path d="M22 10v3" />
							</svg>
						</button>

						{article.link && (
							<button
								type="button"
								className={`feed-icon-button ${copiedLink ? 'is-copied' : ''}`}
								onClick={() => void handleCopyLink()}
								title={copiedLink ? 'Link copied!' : 'Copy article link to share'}
								aria-label="Copy article link to share"
							>
								{copiedLink ? (
									'✓'
								) : (
									<svg
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
										strokeLinecap="round"
										strokeLinejoin="round"
										width="15"
										height="15"
										aria-hidden="true"
									>
										<circle cx="18" cy="5" r="3" />
										<circle cx="6" cy="12" r="3" />
										<circle cx="18" cy="19" r="3" />
										<line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
										<line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
									</svg>
								)}
							</button>
						)}

						{article.link && (
							<a
								className="feed-icon-button"
								href={article.link}
								target="_blank"
								rel="noopener noreferrer"
								title="Open original article in browser"
								aria-label="Open original article in browser"
							>
								<svg
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="2"
									strokeLinecap="round"
									strokeLinejoin="round"
									width="15"
									height="15"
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

				{showTtsPlayer && (
					<TtsPlayer
						articleId={article.id}
						chunks={speechChunks}
						enableAiVoices={enableAiVoices}
						geminiApiKey={geminiApiKey}
						geminiModel={geminiTtsModel}
						geminiBriskPace={geminiBriskPace}
						getCachedAudio={getCachedTtsAudio}
						putCachedAudio={putCachedTtsAudio}
						jumpRequest={ttsJumpRequest}
						autoStart={false}
						onPlayingChange={setIsTtsPlaying}
						onHighlightChange={setTtsHighlight}
						onOpenSettings={handleOpenFeedSettings}
						onClose={() => {
							setShowTtsPlayer(false);
							setIsTtsPlaying(false);
							setTtsHighlight(null);
							setTtsJumpRequest(null);
						}}
					/>
				)}

				<div className="feed-reader-scroll" ref={bodyRef}>
					<article className="feed-reader-article" style={{ fontSize: `${fontSize}px` }}>
						<div className="feed-reader-meta-source">
							{feed?.faviconUrl && (
								<img
									src={feed.faviconUrl}
									alt=""
									className="feed-favicon"
									onError={(e) => {
										e.currentTarget.classList.add('feed-is-hidden');
									}}
								/>
							)}
							<span className="feed-reader-source-name">{feed?.title || 'RSS Feed'}</span>
							{article.publishedAt > 0 && (
								<>
									<span className="feed-dot-sep">·</span>
									<span title={publishedFormatted}>{formatRelativeTime(article.publishedAt)}</span>
								</>
							)}
						</div>

						<h1
							data-tts-block={0}
							className={`feed-reader-title ${showTtsPlayer ? 'feed-tts-selectable-block' : ''} ${
								showTtsPlayer && ttsHighlight?.blockIndex === 0 ? 'feed-tts-active-block' : ''
							}`}
							onClick={(e) => {
								if (!showTtsPlayer) return;
								const selection = window.getSelection()?.toString();
								if (selection && selection.length > 0) return;
								e.preventDefault();
								const offset = getClickedOffsetInBlock(e.currentTarget, e.clientX, e.clientY);
								handleSelectTtsBlock(0, offset);
							}}
						>
							{article.link && !showTtsPlayer ? (
								<a href={article.link} target="_blank" rel="noopener noreferrer">
									{article.title}
								</a>
							) : showTtsPlayer && ttsHighlight?.blockIndex === 0 ? (
								renderHighlightedText(
									article.title,
									ttsHighlight.wordStartInBlock,
									ttsHighlight.wordEndInBlock
								)
							) : (
								article.title
							)}
						</h1>

						<div className="feed-reader-byline">
							{article.author && <span>By {article.author}</span>}
							{article.author && publishedFormatted && <span className="feed-dot-sep">·</span>}
							{publishedFormatted && <span>{publishedFormatted}</span>}
							{readingTimeLabel && (article.author || publishedFormatted) && (
								<span className="feed-dot-sep">·</span>
							)}
							{readingTimeLabel && <span>{readingTimeLabel}</span>}
						</div>

						{article.categories && article.categories.length > 0 && (
							<div className="feed-reader-tags">
								{article.categories.slice(0, 6).map((cat) => (
									<span key={cat} className="feed-tag-chip">
										{cat}
									</span>
								))}
							</div>
						)}

						{article.imageUrl && !contentHasHeroImage && (
							<div className="feed-reader-hero">
								<img src={article.imageUrl} alt={article.title} />
							</div>
						)}

						{renderedContent ? (
							<div className="feed-reader-content">{renderedContent}</div>
						) : (
							<div className="feed-reader-content">
								<p>{article.summary || 'No preview content available for this article.'}</p>
							</div>
						)}

						<div className="feed-reader-footer">
							<button
								type="button"
								className={state.read ? 'feed-btn-secondary' : 'feed-btn-primary'}
								onClick={() => void plugin.store.setArticleRead(article.id, !state.read)}
							>
								{state.read ? '✓ Marked as Read (Undo)' : '✓ Mark as Read'}
							</button>

							{article.link && (
								<a
									className="feed-btn-secondary"
									href={article.link}
									target="_blank"
									rel="noopener noreferrer"
								>
									<span>Read Original Article</span>
									<svg
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
										strokeLinecap="round"
										strokeLinejoin="round"
										width="14"
										height="14"
										aria-hidden="true"
									>
										<path d="M15 3h6v6" />
										<path d="M10 14 21 3" />
										<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
									</svg>
								</a>
							)}
						</div>
					</article>
				</div>
			</div>
		</div>
	);
};
