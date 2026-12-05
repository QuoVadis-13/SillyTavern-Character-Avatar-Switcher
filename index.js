(() => {
    'use strict';

    const EXTENSION = 'character-avatar-gallery';
    const DB_NAME = 'st-character-avatar-gallery';
    const DB_VERSION = 1;
    const STORE = 'character-galleries';
    const MAX_IMAGES = 8; // Includes the original avatar.
    const MAX_EDGE = 1400;

    let dbPromise;
    let context;
    let widget;
    let popup;
    let popupPortal;
    let fileInput;
    let selectedCharacterKey = null;
    let selectedCharacterId = null;
    let gallery = [];
    let currentIndex = 0;
    let isUploading = false;
    let refreshObserver;
    let outsideClickHandler;
    let previewLoadToken = 0;
    const decodedImageCache = new Map();

    const $ = (selector) => {
        // The popup is portaled to <body> so composer/theme opacity cannot affect it.
        if (popupPortal) {
            if (selector === '.cag-popup') return popupPortal.querySelector('.cag-popup');
            const popupMatch = popupPortal.querySelector(selector);
            if (popupMatch) return popupMatch;
        }
        return widget?.querySelector(selector);
    };

    function getSelectedCharacter() {
        context = window.SillyTavern?.getContext?.();
        if (!context || context.characterId === undefined || context.characterId === null) return null;
        const character = context.characters?.[context.characterId];
        if (!character?.avatar) return null;
        return {
            id: context.characterId,
            character,
            avatar: String(character.avatar),
            key: String(character.avatar),
        };
    }

    function openDatabase() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: 'avatar' });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        return dbPromise;
    }

    async function readRecord(avatar) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(avatar);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    }

    async function writeRecord(avatar, images, index) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put({
                avatar,
                images: images.slice(0, MAX_IMAGES),
                currentIndex: Math.max(0, Math.min(index, images.length - 1)),
                updatedAt: Date.now(),
            });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    function notify(message, type = 'info') {
        if (window.toastr?.[type]) window.toastr[type](message, 'Character Avatar Gallery');
        else console.info(`[${EXTENSION}] ${message}`);
    }

    function createWidget() {
        if (widget) return;
        widget = document.createElement('div');
        widget.id = 'st-character-avatar-gallery';
        widget.innerHTML = `
            <button type="button" class="cag-trigger" title="Character avatar gallery" aria-label="Open character avatar gallery" aria-expanded="false">
                <i class="fa-solid fa-images" aria-hidden="true"></i>
            </button>
            <section class="cag-popup" role="dialog" aria-label="Character avatar gallery" aria-hidden="true" hidden>
                <header class="cag-header">
                    <span class="cag-title">Character gallery</span>
                    <span class="cag-count">1 / 1</span>
                </header>
                <div class="cag-preview-wrap">
                    <button type="button" class="cag-nav cag-prev" title="Previous image" aria-label="Previous image">
                        <i class="fa-solid fa-chevron-left"></i>
                    </button>
                    <img class="cag-preview" alt="Selected character avatar preview">
                    <button type="button" class="cag-nav cag-next" title="Next image" aria-label="Next image">
                        <i class="fa-solid fa-chevron-right"></i>
                    </button>
                </div>
                <div class="cag-main-view">
                    <div class="cag-actions">
                        <button type="button" class="cag-action cag-add">
                            <i class="fa-solid fa-plus"></i><span>Add images</span>
                        </button>
                        <button type="button" class="cag-action cag-remove">
                            <i class="fa-solid fa-trash-can"></i><span>Remove</span>
                        </button>
                    </div>
                    <button type="button" class="cag-action cag-open-manager">
                        <i class="fa-solid fa-grip"></i><span>Manage images (8 slots)</span>
                    </button>
                    <div class="cag-footnote">Changes the character's actual SillyTavern avatar</div>
                </div>
                <div class="cag-manager-view" hidden>
                    <div class="cag-manager-heading">
                        <span>All image slots</span>
                        <span class="cag-manager-count">1 / 8 used</span>
                    </div>
                    <div class="cag-slot-grid" aria-label="Eight character avatar slots"></div>
                    <button type="button" class="cag-action cag-back-to-gallery">
                        <i class="fa-solid fa-arrow-left"></i><span>Back to gallery</span>
                    </button>
                    <div class="cag-footnote">Select a thumbnail to use it. Use × to delete an alternative.</div>
                </div>
            </section>
        `;
        fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.multiple = true;
        fileInput.hidden = true;
        widget.append(fileInput);

        const rightSide = document.querySelector('#rightSendForm');
        const sendButton = document.querySelector('#send_but');
        if (rightSide && sendButton) {
            // The gallery trigger sits immediately after the Send button, in the circled composer area.
            sendButton.insertAdjacentElement('afterend', widget);
        } else {
            document.querySelector('#send_form')?.append(widget);
        }

        // Render the popup under <body>, not inside the composer. Some themes
        // apply opacity to composer ancestors after avatar changes; child opacity
        // cannot override ancestor opacity. Portaling removes that inheritance.
        popup = widget.querySelector('.cag-popup');
        popupPortal = document.createElement('div');
        popupPortal.id = 'cag-popup-portal';
        popupPortal.append(popup);
        document.body.append(popupPortal);

        $('.cag-trigger').addEventListener('click', togglePopup);
        $('.cag-prev').addEventListener('click', () => selectImage(currentIndex - 1));
        $('.cag-next').addEventListener('click', () => selectImage(currentIndex + 1));
        $('.cag-add').addEventListener('click', () => fileInput.click());
        $('.cag-remove').addEventListener('click', removeCurrentImage);
        $('.cag-open-manager').addEventListener('click', openManager);
        $('.cag-back-to-gallery').addEventListener('click', closeManager);
        $('.cag-slot-grid').addEventListener('click', onSlotGridClick);
        fileInput.addEventListener('change', addImages);

        outsideClickHandler = (event) => {
            if (!widget?.contains(event.target) && !popupPortal?.contains(event.target)) closePopup();
        };
        document.addEventListener('pointerdown', outsideClickHandler);
        window.addEventListener('resize', positionPopup);
        window.addEventListener('scroll', positionPopup, true);
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') closePopup();
        });
    }

    function positionPopup() {
        const trigger = $('.cag-trigger');
        const panel = $('.cag-popup');
        if (!trigger || !panel || panel.hidden) return;
        const rect = trigger.getBoundingClientRect();
        panel.style.setProperty('position', 'fixed', 'important');
        panel.style.setProperty('right', `${Math.max(8, window.innerWidth - rect.right)}px`, 'important');
        panel.style.setProperty('bottom', `${Math.max(8, window.innerHeight - rect.top + 10)}px`, 'important');
        panel.style.setProperty('left', 'auto', 'important');
        panel.style.setProperty('top', 'auto', 'important');
    }

    function togglePopup() {
        if ($('.cag-popup').hidden) {
            $('.cag-popup').hidden = false;
            enforceOpaquePopup();
            $('.cag-popup').setAttribute('aria-hidden', 'false');
            $('.cag-trigger').setAttribute('aria-expanded', 'true');
            positionPopup();
            updatePopup();
            // Close on outside click, but allow clicks within the popup.
        } else {
            closePopup();
        }
    }

    function closePopup() {
        if (!widget || $('.cag-popup').hidden) return;
        $('.cag-popup').hidden = true;
        $('.cag-popup').setAttribute('aria-hidden', 'true');
        $('.cag-trigger').setAttribute('aria-expanded', 'false');
    }

    function setWidgetVisible(visible) {
        if (!widget) return;
        widget.classList.toggle('cag-no-character', !visible);
        if (!visible) closePopup();
    }

    function enforceOpaquePopup() {
        const popup = $('.cag-popup');
        if (!popup) return;
        // Re-apply after avatar swaps because the host/theme can restyle the
        // floating UI during the same DOM update.
        popup.style.setProperty('background', 'rgb(35, 35, 38)', 'important');
        popup.style.setProperty('background-color', 'rgb(35, 35, 38)', 'important');
        popup.style.setProperty('background-image', 'none', 'important');
        popup.style.setProperty('opacity', '1', 'important');
        popup.style.setProperty('backdrop-filter', 'none', 'important');
        popup.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
        popup.style.setProperty('filter', 'none', 'important');
        popup.style.setProperty('isolation', 'isolate', 'important');
        popup.style.setProperty('z-index', '10000', 'important');
        popup.querySelectorAll('*').forEach((node) => {
            node.style.setProperty('opacity', '1', 'important');
            node.style.setProperty('filter', 'none', 'important');
        });
    }


    function preloadImageData(data) {
        if (!data) return Promise.resolve();
        const cached = decodedImageCache.get(data);
        if (cached) {
            // Refresh LRU order without changing the decoded image.
            decodedImageCache.delete(data);
            decodedImageCache.set(data, cached);
            return cached.promise;
        }

        const image = new Image();
        image.decoding = 'async';
        image.src = data;
        const promise = typeof image.decode === 'function'
            ? image.decode().catch(() => undefined)
            : new Promise((resolve) => {
                if (image.complete) return resolve();
                image.onload = resolve;
                image.onerror = resolve;
            });

        decodedImageCache.set(data, { image, promise });
        // Keep only a tiny working set: current + previous + next.
        while (decodedImageCache.size > 4) {
            decodedImageCache.delete(decodedImageCache.keys().next().value);
        }
        return promise;
    }

    async function displayPreview(data) {
        const preview = $('.cag-preview');
        if (!preview || !data || preview.dataset.gallerySrc === data) return;

        const token = ++previewLoadToken;
        preview.classList.add('cag-loading');
        await preloadImageData(data);

        // A fast sequence of clicks must never let an older decode win.
        if (token !== previewLoadToken) return;
        preview.src = data;
        preview.dataset.gallerySrc = data;
        preview.classList.remove('cag-loading');
    }

    function preloadNearbyImages(index) {
        if (gallery.length < 2) return;
        const previous = (index - 1 + gallery.length) % gallery.length;
        const next = (index + 1) % gallery.length;
        void preloadImageData(gallery[previous]?.data);
        void preloadImageData(gallery[next]?.data);
    }

    function refreshManagerIfOpen() {
        const manager = $('.cag-manager-view');
        if (manager && !manager.hidden) renderSlots();
    }

    function syncManagerControls() {
        const grid = $('.cag-slot-grid');
        if (!grid) return;
        for (const button of grid.querySelectorAll('button')) {
            button.disabled = isUploading ||
                (button.dataset.action === 'add' && gallery.length >= MAX_IMAGES);
        }
    }

    function updatePopup() {
        enforceOpaquePopup();
        positionPopup();

        if (!widget || !gallery.length) return;
        currentIndex = Math.max(0, Math.min(currentIndex, gallery.length - 1));
        const image = gallery[currentIndex];
        $('.cag-count').textContent = `${currentIndex + 1} / ${gallery.length}`;
        void displayPreview(image.data);
        preloadNearbyImages(currentIndex);
        $('.cag-preview').alt = `Character avatar ${currentIndex + 1} of ${gallery.length}`;
        $('.cag-prev').disabled = gallery.length < 2 || isUploading;
        $('.cag-next').disabled = gallery.length < 2 || isUploading;
        $('.cag-add').disabled = gallery.length >= MAX_IMAGES || isUploading;
        $('.cag-remove').disabled = currentIndex === 0 || isUploading;
        $('.cag-trigger').disabled = isUploading;
        widget.classList.toggle('cag-busy', isUploading);

        // Update manager button states cheaply. Rebuild its thumbnails only when
        // the gallery contents or selected slot actually change.
        syncManagerControls();
    }

    function openManager() {
        $('.cag-main-view').hidden = true;
        $('.cag-manager-view').hidden = false;
        renderSlots();
    }

    function closeManager() {
        if (!$('.cag-manager-view') || !$('.cag-main-view')) return;
        $('.cag-manager-view').hidden = true;
        $('.cag-main-view').hidden = false;
    }

    function renderSlots() {
        const grid = $('.cag-slot-grid');
        if (!grid) return;
        $('.cag-manager-count').textContent = `${gallery.length} / ${MAX_IMAGES} used`;
        grid.replaceChildren();

        for (let slot = 0; slot < MAX_IMAGES; slot++) {
            const item = gallery[slot] || null;
            const cell = document.createElement('div');
            cell.className = `cag-slot${item ? ' is-filled' : ' is-empty'}${slot === currentIndex ? ' is-active' : ''}${slot === 0 ? ' is-original' : ''}`;

            if (item) {
                const select = document.createElement('button');
                select.type = 'button';
                select.className = 'cag-slot-select';
                select.dataset.action = 'select';
                select.dataset.slot = String(slot);
                select.title = slot === 0 ? 'Original avatar — click to restore' : `Use image ${slot + 1}`;

                const image = document.createElement('img');
                image.src = item.data;
                image.alt = `Avatar image ${slot + 1}`;
                select.append(image);

                const label = document.createElement('span');
                label.className = 'cag-slot-label';
                label.textContent = slot === 0 ? 'Original' : `Image ${slot + 1}`;
                select.append(label);
                cell.append(select);

                if (slot === currentIndex) {
                    const active = document.createElement('span');
                    active.className = 'cag-slot-active';
                    active.textContent = 'Active';
                    cell.append(active);
                }

                if (slot > 0) {
                    const remove = document.createElement('button');
                    remove.type = 'button';
                    remove.className = 'cag-slot-delete';
                    remove.dataset.action = 'delete';
                    remove.dataset.slot = String(slot);
                    remove.title = `Delete image ${slot + 1}`;
                    remove.setAttribute('aria-label', `Delete image ${slot + 1}`);
                    remove.textContent = '×';
                    cell.append(remove);
                }
            } else {
                const add = document.createElement('button');
                add.type = 'button';
                add.className = 'cag-slot-empty-button';
                add.dataset.action = 'add';
                add.dataset.slot = String(slot);
                add.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i><span>Empty</span>';
                add.title = `Add image (slot ${slot + 1})`;
                cell.append(add);
            }
            grid.append(cell);
        }

        for (const button of grid.querySelectorAll('button')) {
            button.disabled = isUploading || (button.dataset.action === 'add' && gallery.length >= MAX_IMAGES);
        }
    }

    function onSlotGridClick(event) {
        const button = event.target.closest('button[data-action]');
        if (!button || isUploading) return;
        const slot = Number(button.dataset.slot);
        if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_IMAGES) return;

        if (button.dataset.action === 'select') {
            selectImage(slot);
        } else if (button.dataset.action === 'delete') {
            removeImageAt(slot);
        } else if (button.dataset.action === 'add') {
            openFilePicker();
        }
    }

    function openFilePicker() {
        if (!fileInput || isUploading || gallery.length >= MAX_IMAGES) return;
        fileInput.click();
    }

    function dataUrlToBlob(dataUrl) {
        const [header, encoded] = dataUrl.split(',');
        const mime = header.match(/data:(.*?);base64/)?.[1] || 'image/png';
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    }

    async function fetchOriginalAvatar(avatar) {
        const response = await fetch(`/characters/${encodeURIComponent(avatar)}`, {
            credentials: 'same-origin',
            cache: 'no-store',
        });
        if (!response.ok) throw new Error(`Could not load original avatar (${response.status}).`);
        const blob = await response.blob();
        return await blobToDataUrl(blob);
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    }

    function optimizeImage(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(reader.error);
            reader.onload = () => {
                const image = new Image();
                image.onerror = () => reject(new Error(`Could not read ${file.name}.`));
                image.onload = () => {
                    const scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
                    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
                    const ctx = canvas.getContext('2d');
                    ctx.imageSmoothingEnabled = false;
                    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
                    // PNG keeps pixel-art edges crisp and is accepted by SillyTavern's avatar uploader.
                    resolve(canvas.toDataURL('image/png'));
                };
                image.src = String(reader.result);
            };
            reader.readAsDataURL(file);
        });
    }

    async function ensureGallery(selected) {
        const record = await readRecord(selected.avatar);
        if (record?.images?.length) {
            gallery = record.images.filter(item => item && typeof item.data === 'string').slice(0, MAX_IMAGES);
            currentIndex = Math.max(0, Math.min(Number(record.currentIndex) || 0, gallery.length - 1));
            if (gallery.length) return;
        }

        // First use: save the currently installed character avatar as the immutable gallery original.
        const original = await fetchOriginalAvatar(selected.avatar);
        gallery = [{ data: original, label: 'Original', original: true }];
        currentIndex = 0;
        await writeRecord(selected.avatar, gallery, currentIndex);
    }

    function avatarFilenameFromThumbnail(src) {
        try {
            const url = new URL(src, window.location.href);
            return url.searchParams.get('file');
        } catch {
            return null;
        }
    }

    function refreshVisibleAvatarImages(avatarKey) {
        const thumbnailUrl = context.getThumbnailUrl
            ? context.getThumbnailUrl('avatar', avatarKey)
            : `/thumbnail?type=avatar&file=${encodeURIComponent(avatarKey)}`;

        // IMPORTANT: keep the original thumbnail URL byte-for-byte. SillyTavern's
        // delegated .mes .avatar click handler extracts the filename after the
        // final "=". Appending a cache-buster query parameter breaks that parser.
        for (const img of document.querySelectorAll('.mes .avatar img, #right-nav-panel img, #character_popup img')) {
            const srcAttribute = img.getAttribute('src') || '';
            const filename = avatarFilenameFromThumbnail(srcAttribute);
            if (filename === avatarKey || decodeURIComponentSafe(filename) === avatarKey) {
                img.src = '';
                img.setAttribute('src', srcAttribute);
            }
        }

        // If the native enlarged avatar is already open, update its image in place.
        // Do not remove the zoom container or change its event handlers: SillyTavern
        // owns those and will continue to handle close/reopen normally.
        const charName = avatarKey.replace(/\.png$/i, '');
        for (const zoom of document.querySelectorAll('.zoomed_avatar[forChar]')) {
            const owner = zoom.getAttribute('forChar');
            if (owner !== charName && decodeURIComponentSafe(owner) !== charName) continue;
            const image = zoom.querySelector('img');
            if (!image) continue;
            const fullUrl = `/characters/${encodeURIComponent(avatarKey)}`;
            image.src = '';
            image.setAttribute('src', fullUrl);
            image.setAttribute('data-izoomify-url', fullUrl);
            if (image.dataset) image.dataset.izoomifyUrl = fullUrl;
        }
    }

    function decodeURIComponentSafe(value) {
        if (value == null) return null;
        try { return decodeURIComponent(value); } catch { return value; }
    }

    async function uploadAvatar(dataUrl, avatarKey) {
        const blob = dataUrlToBlob(dataUrl);
        const formData = new FormData();
        formData.append('avatar', blob, 'avatar.png');
        formData.append('avatar_url', avatarKey);

        const headers = context.getRequestHeaders
            ? context.getRequestHeaders({ omitContentType: true })
            : {};

        const response = await fetch('/api/characters/edit-avatar', {
            method: 'POST',
            headers,
            body: formData,
            credentials: 'same-origin',
        });
        if (!response.ok) {
            const message = await response.text();
            throw new Error(message || `Avatar upload failed (${response.status}).`);
        }

        const thumbnailUrl = context.getThumbnailUrl
            ? context.getThumbnailUrl('avatar', avatarKey)
            : `/thumbnail?type=avatar&file=${encodeURIComponent(avatarKey)}`;

        // Let SillyTavern's endpoint complete its cache invalidation, then warm both
        // image URLs. Do not append query parameters to thumbnail src attributes.
        await Promise.all([
            fetch(thumbnailUrl, { method: 'GET', cache: 'reload', credentials: 'same-origin' }),
            fetch(`/characters/${encodeURIComponent(avatarKey)}`, {
                method: 'GET',
                cache: 'reload',
                credentials: 'same-origin',
            }),
        ]);

        refreshVisibleAvatarImages(avatarKey);

        // Preserve the v2.0 character-model refresh/event path which was confirmed
        // by the user to switch the actual character avatar successfully.
        if (context.getOneCharacter) {
            await context.getOneCharacter(avatarKey);
        }
        const updated = context.characters?.[context.characterId];
        const eventTypes = context.eventTypes || context.event_types;
        if (context.eventSource && eventTypes?.CHARACTER_EDITED && updated) {
            await context.eventSource.emit(eventTypes.CHARACTER_EDITED, {
                detail: { id: context.characterId, character: updated },
            });
        }
    }

    async function selectImage(nextIndex) {
        if (isUploading || !gallery.length || !selectedCharacterKey) return;
        const normalized = (nextIndex + gallery.length) % gallery.length;
        if (normalized === currentIndex) return;

        const previousIndex = currentIndex;
        // Update the gallery preview immediately while the avatar upload runs.
        // This makes navigation feel responsive without pretending the server
        // avatar has changed before the request succeeds.
        currentIndex = normalized;
        isUploading = true;
        updatePopup();
        refreshManagerIfOpen();
        try {
            await uploadAvatar(gallery[normalized].data, selectedCharacterKey);
            await writeRecord(selectedCharacterKey, gallery, currentIndex);
            notify(`Avatar changed to image ${currentIndex + 1} of ${gallery.length}.`, 'success');
        } catch (error) {
            currentIndex = previousIndex;
            console.error(`[${EXTENSION}] Avatar switch failed`, error);
            updatePopup();
            refreshManagerIfOpen();
            notify(`Could not change avatar: ${error.message}`, 'error');
        } finally {
            isUploading = false;
            updatePopup();
            refreshManagerIfOpen();
        }
    }

    async function addImages() {
        const files = [...(fileInput.files || [])];
        fileInput.value = '';
        if (!files.length || !selectedCharacterKey) return;

        const slots = MAX_IMAGES - gallery.length;
        if (slots <= 0) {
            notify(`This character already has the ${MAX_IMAGES}-image limit.`, 'warning');
            return;
        }

        isUploading = true;
        updatePopup();
        try {
            for (const file of files.slice(0, slots)) {
                if (!file.type.startsWith('image/')) continue;
                gallery.push({
                    data: await optimizeImage(file),
                    label: file.name,
                    original: false,
                });
            }
            await writeRecord(selectedCharacterKey, gallery, currentIndex);
            updatePopup();
            refreshManagerIfOpen();
            notify(`${gallery.length - 1} alternative image(s) saved.`, 'success');
            if (files.length > slots) notify(`Only ${slots} additional image slot(s) were available.`, 'warning');
        } catch (error) {
            console.error(`[${EXTENSION}] Image import failed`, error);
            notify(`Could not add image: ${error.message}`, 'error');
        } finally {
            isUploading = false;
            updatePopup();
            refreshManagerIfOpen();
        }
    }

    async function removeCurrentImage() {
        await removeImageAt(currentIndex);
    }

    async function removeImageAt(slotIndex) {
        if (isUploading || !selectedCharacterKey || !Number.isInteger(slotIndex)) return;
        if (slotIndex <= 0 || slotIndex >= gallery.length) {
            if (slotIndex === 0) notify('The original avatar is protected so you can always restore it.', 'warning');
            return;
        }

        const oldGallery = gallery.slice();
        const oldIndex = currentIndex;
        const nextGallery = oldGallery.filter((_, index) => index !== slotIndex);
        const deletingActive = slotIndex === oldIndex;

        let nextIndex = oldIndex;
        if (deletingActive) {
            // Prefer the previous slot when deleting the active image; this also
            // handles deleting the final occupied slot (e.g. 4/4).
            nextIndex = Math.max(0, slotIndex - 1);
        } else if (slotIndex < oldIndex) {
            nextIndex = oldIndex - 1;
        }
        nextIndex = Math.max(0, Math.min(nextIndex, nextGallery.length - 1));

        isUploading = true;
        updatePopup();
        try {
            // Change the server avatar first only if the removed image is active.
            // Inactive deletions never need to upload an avatar.
            if (deletingActive) {
                await uploadAvatar(nextGallery[nextIndex].data, selectedCharacterKey);
            }

            gallery = nextGallery;
            currentIndex = nextIndex;
            await writeRecord(selectedCharacterKey, gallery, currentIndex);
            notify(`Deleted image ${slotIndex + 1}. ${gallery.length}/${MAX_IMAGES} slots used.`, 'success');
        } catch (error) {
            gallery = oldGallery;
            currentIndex = oldIndex;
            console.error(`[${EXTENSION}] Image deletion failed`, error);
            notify(`Could not delete image: ${error.message}`, 'error');
        } finally {
            isUploading = false;
            updatePopup();
            refreshManagerIfOpen();
        }
    }

    async function refreshCharacter() {
        const selected = getSelectedCharacter();
        if (!selected) {
            selectedCharacterKey = null;
            selectedCharacterId = null;
            gallery = [];
            setWidgetVisible(false);
            return;
        }

        setWidgetVisible(true);
        const changed = selected.avatar !== selectedCharacterKey || selected.id !== selectedCharacterId;
        if (!changed) return;

        selectedCharacterKey = selected.avatar;
        selectedCharacterId = selected.id;
        gallery = [];
        currentIndex = 0;
        closePopup();
        closeManager();

        try {
            await ensureGallery(selected);
            updatePopup();
        } catch (error) {
            console.error(`[${EXTENSION}] Could not initialize gallery`, error);
            notify(`Could not load this character's gallery: ${error.message}`, 'error');
        }
    }

    function queueRefresh() {
        requestAnimationFrame(() => requestAnimationFrame(() => refreshCharacter()));
    }

    function init() {
        context = window.SillyTavern?.getContext?.();
        if (!context) {
            console.warn(`[${EXTENSION}] SillyTavern context not available.`);
            return;
        }
        createWidget();

        const eventTypes = context.eventTypes || context.event_types || {};
        for (const name of ['CHARACTER_SELECTED', 'CHAT_CHANGED', 'APP_READY', 'CHARACTER_EDITED']) {
            if (eventTypes[name]) context.eventSource?.on(eventTypes[name], queueRefresh);
        }

        // Theme extensions may rebuild the composer; reattach the trigger if needed.
        refreshObserver = new MutationObserver(() => {
            const sendButton = document.querySelector('#send_but');
            if (sendButton && widget && !sendButton.parentElement.contains(widget)) {
                sendButton.insertAdjacentElement('afterend', widget);
            }
        });
        const composer = document.querySelector('#send_form') || document.body;
        refreshObserver.observe(composer, { childList: true, subtree: true });

        queueRefresh();
        console.info(`[${EXTENSION}] v3.0.0 loaded.`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
