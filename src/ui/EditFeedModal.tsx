import * as React from 'react';
import { Notice } from 'obsidian';
import type FeedPlugin from '../main';
import { FeedFolder, FeedSubscription } from '../types';
import { formatRelativeTime } from './useFeedStore';

interface EditFeedModalProps {
	plugin: FeedPlugin;
	feed: FeedSubscription;
	folders: FeedFolder[];
	onClose: () => void;
	onDeleted?: (feedId: string) => void;
}

export const EditFeedModal: React.FC<EditFeedModalProps> = ({
	plugin,
	feed,
	folders,
	onClose,
	onDeleted,
}) => {
	const [title, setTitle] = React.useState(feed.title);
	const [url, setUrl] = React.useState(feed.url);
	const [folderId, setFolderId] = React.useState<string>(feed.folderId || '');
	const [saving, setSaving] = React.useState(false);
	const [confirmDelete, setConfirmDelete] = React.useState(false);

	React.useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') onClose();
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [onClose]);

	const handleSave = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!url.trim()) return;
		setSaving(true);
		try {
			await plugin.store.updateFeed(feed.id, {
				title: title.trim() || feed.title,
				url: url.trim(),
				folderId: folderId || null,
			});
			new Notice(`Updated "${title.trim() || feed.title}".`);
			onClose();
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async () => {
		setSaving(true);
		try {
			await plugin.store.deleteFeed(feed.id);
			new Notice(`Unsubscribed from "${feed.title}".`);
			onDeleted?.(feed.id);
			onClose();
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="feed-modal-overlay" onClick={onClose}>
			<div className="feed-modal feed-modal-compact" onClick={(e) => e.stopPropagation()}>
				<div className="feed-modal-header">
					<h2>Edit Feed</h2>
					<button className="feed-close-btn" onClick={onClose} aria-label="Close">
						&times;
					</button>
				</div>

				<div className="feed-modal-body">
					{feed.lastError && (
						<div className="feed-error">
							<strong>Last fetch error:</strong> {feed.lastError}
						</div>
					)}

					<form className="feed-form" onSubmit={(e) => void handleSave(e)}>
						<div className="feed-form-field">
							<label htmlFor="edit-feed-title">Feed Name</label>
							<input
								id="edit-feed-title"
								type="text"
								value={title}
								onChange={(e) => setTitle(e.target.value)}
								disabled={saving}
							/>
						</div>

						<div className="feed-form-field">
							<label htmlFor="edit-feed-url">Feed URL</label>
							<input
								id="edit-feed-url"
								type="text"
								value={url}
								onChange={(e) => setUrl(e.target.value)}
								disabled={saving}
							/>
						</div>

						<div className="feed-form-field">
							<label htmlFor="edit-feed-folder">Folder</label>
							<select
								id="edit-feed-folder"
								value={folderId}
								onChange={(e) => setFolderId(e.target.value)}
								disabled={saving}
							>
								<option value="">Uncategorized</option>
								{folders.map((f) => (
									<option key={f.id} value={f.id}>
										{f.name}
									</option>
								))}
							</select>
						</div>

						{feed.lastFetchedAt && (
							<div className="feed-form-meta">
								Last fetched {formatRelativeTime(feed.lastFetchedAt)}
							</div>
						)}

						<div className="feed-modal-actions feed-modal-actions-spread">
							<div>
								{!confirmDelete ? (
									<button
										type="button"
										className="feed-btn-danger"
										onClick={() => setConfirmDelete(true)}
										disabled={saving}
									>
										Unsubscribe
									</button>
								) : (
									<button
										type="button"
										className="feed-btn-danger-solid"
										onClick={() => void handleDelete()}
										disabled={saving}
									>
										Confirm Unsubscribe
									</button>
								)}
							</div>

							<div className="feed-modal-actions-right">
								<button
									type="button"
									className="feed-btn-secondary"
									onClick={() => {
										void plugin.refreshSingleFeed(feed.id, true);
									}}
									disabled={saving}
								>
									↻ Refresh
								</button>
								<button type="submit" className="feed-btn-primary" disabled={saving}>
									Save
								</button>
							</div>
						</div>
					</form>
				</div>
			</div>
		</div>
	);
};
