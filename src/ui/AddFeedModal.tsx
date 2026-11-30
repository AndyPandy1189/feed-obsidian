import * as React from 'react';
import { Notice } from 'obsidian';
import type FeedPlugin from '../main';
import { FeedFolder } from '../types';

interface AddFeedModalProps {
	plugin: FeedPlugin;
	folders: FeedFolder[];
	defaultFolderId?: string | null;
	defaultMode?: 'feed' | 'opml';
	onClose: () => void;
}

export const AddFeedModal: React.FC<AddFeedModalProps> = ({
	plugin,
	folders,
	defaultFolderId = null,
	defaultMode = 'feed',
	onClose,
}) => {
	const [mode, setMode] = React.useState<'feed' | 'opml'>(defaultMode);
	const [url, setUrl] = React.useState('');
	const [customTitle, setCustomTitle] = React.useState('');
	const [folderId, setFolderId] = React.useState<string>(defaultFolderId || '');
	const [newFolderName, setNewFolderName] = React.useState('');
	const [showNewFolder, setShowNewFolder] = React.useState(false);

	const [opmlText, setOpmlText] = React.useState('');
	const [loading, setLoading] = React.useState(false);
	const [error, setError] = React.useState('');

	React.useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [onClose]);

	const handleSubscribe = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmedUrl = url.trim();
		if (!trimmedUrl) {
			setError('Please enter an RSS feed URL or website URL.');
			return;
		}

		setLoading(true);
		setError('');

		try {
			let resolvedFolderId: string | null = folderId || null;
			if (showNewFolder && newFolderName.trim()) {
				const created = await plugin.store.createFolder(newFolderName.trim());
				resolvedFolderId = created.id;
			}

			const { feed, addedArticles } = await plugin.subscribeFeed({
				url: trimmedUrl,
				customTitle: customTitle.trim() || undefined,
				folderId: resolvedFolderId,
			});

			new Notice(`Subscribed to "${feed.title}" (${addedArticles} articles loaded).`);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to add feed.');
		} finally {
			setLoading(false);
		}
	};

	const handleOpmlFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;
		const reader = new FileReader();
		reader.onload = () => {
			setOpmlText(typeof reader.result === 'string' ? reader.result : '');
			setError('');
		};
		reader.onerror = () => {
			setError('Could not read the selected OPML file.');
		};
		reader.readAsText(file);
	};

	const handleImportOpml = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!opmlText.trim()) {
			setError('Please choose an OPML file or paste OPML XML.');
			return;
		}
		setLoading(true);
		setError('');
		try {
			await plugin.importOpmlXml(opmlText);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to import OPML.');
		} finally {
			setLoading(false);
		}
	};

	return (
		<div className="feed-modal-overlay" onClick={onClose}>
			<div className="feed-modal" onClick={(e) => e.stopPropagation()}>
				<div className="feed-modal-header">
					<h2>Add to Feed</h2>
					<button className="feed-close-btn" onClick={onClose} aria-label="Close">
						&times;
					</button>
				</div>

				<div className="feed-modal-tabs">
					<button
						type="button"
						className={`feed-tab ${mode === 'feed' ? 'active' : ''}`}
						onClick={() => {
							setMode('feed');
							setError('');
						}}
					>
						RSS Feed URL
					</button>
					<button
						type="button"
						className={`feed-tab ${mode === 'opml' ? 'active' : ''}`}
						onClick={() => {
							setMode('opml');
							setError('');
						}}
					>
						Import / Export OPML
					</button>
				</div>

				<div className="feed-modal-body">
					{error && <div className="feed-error">{error}</div>}

					{mode === 'feed' ? (
						<form className="feed-form" onSubmit={(e) => void handleSubscribe(e)}>
							<div className="feed-form-field">
								<label htmlFor="feed-url-input">Feed or Website URL</label>
								<input
									id="feed-url-input"
									type="text"
									placeholder="https://example.com/rss.xml or https://example.com"
									value={url}
									onChange={(e) => setUrl(e.target.value)}
									autoFocus
									disabled={loading}
								/>
								<span className="feed-form-hint">
									Supports RSS, Atom, JSON Feed, or a regular website URL (auto-discovered).
								</span>
							</div>

							<div className="feed-form-field">
								<label htmlFor="feed-title-input">Custom Name (optional)</label>
								<input
									id="feed-title-input"
									type="text"
									placeholder="Leave blank to use feed's own title"
									value={customTitle}
									onChange={(e) => setCustomTitle(e.target.value)}
									disabled={loading}
								/>
							</div>

							<div className="feed-form-field">
								<div className="feed-form-label-row">
									<label htmlFor="feed-folder-select">Folder</label>
									<button
										type="button"
										className="feed-link-btn"
										onClick={() => setShowNewFolder(!showNewFolder)}
									>
										{showNewFolder ? 'Use existing folder' : '+ New folder'}
									</button>
								</div>

								{showNewFolder ? (
									<input
										type="text"
										placeholder="New folder name (e.g. Tech, Design)"
										value={newFolderName}
										onChange={(e) => setNewFolderName(e.target.value)}
										disabled={loading}
									/>
								) : (
									<select
										id="feed-folder-select"
										value={folderId}
										onChange={(e) => setFolderId(e.target.value)}
										disabled={loading}
									>
										<option value="">Uncategorized</option>
										{folders.map((f) => (
											<option key={f.id} value={f.id}>
												{f.name}
											</option>
										))}
									</select>
								)}
							</div>

							<div className="feed-modal-actions">
								<button type="button" className="feed-btn-secondary" onClick={onClose} disabled={loading}>
									Cancel
								</button>
								<button type="submit" className="feed-btn-primary" disabled={loading}>
									{loading ? 'Fetching Feed...' : 'Subscribe'}
								</button>
							</div>
						</form>
					) : (
						<form className="feed-form" onSubmit={(e) => void handleImportOpml(e)}>
							<div className="feed-form-field">
								<label htmlFor="feed-opml-file">Choose OPML file</label>
								<input
									id="feed-opml-file"
									type="file"
									accept=".opml,.xml,text/xml,application/xml"
									onChange={handleOpmlFileChange}
									disabled={loading}
								/>
							</div>

							<div className="feed-form-field">
								<label htmlFor="feed-opml-textarea">Or paste OPML XML</label>
								<textarea
									id="feed-opml-textarea"
									rows={7}
									placeholder="<opml version=&quot;2.0&quot;>...</opml>"
									value={opmlText}
									onChange={(e) => setOpmlText(e.target.value)}
									disabled={loading}
								/>
							</div>

							<div className="feed-modal-actions feed-modal-actions-spread">
								<button
									type="button"
									className="feed-btn-secondary"
									onClick={() => plugin.exportOpmlFile()}
									disabled={loading}
								>
									Export Current OPML
								</button>
								<div className="feed-modal-actions-right">
									<button type="button" className="feed-btn-secondary" onClick={onClose} disabled={loading}>
										Cancel
									</button>
									<button type="submit" className="feed-btn-primary" disabled={loading}>
										{loading ? 'Importing...' : 'Import OPML'}
									</button>
								</div>
							</div>
						</form>
					)}
				</div>
			</div>
		</div>
	);
};
