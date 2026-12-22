import RenderOptimizations from "../../lib/render-optimizations.js";

/**
 * Cuts region highlights out where effects above the interface are drawn.
 */
export const VoidingEffect = (Base) => class extends Base {
	/**
	 * Register an ERASE-blend proxy container in the interface group so
	 * this effect visually punches through region highlights that draw
	 * above the primary canvas group.
	 *
	 * The proxy itself has no geometry. Its `render` callback reaches back
	 * into this effect's sub-tree and re-renders every visible mesh/graphic/
	 * text element with BLEND_MODES.ERASE. InterfaceCanvasGroup has a
	 * VoidFilter that isolates its framebuffer, so the erase is constrained
	 * to interface-group pixels only.
	 *
	 * @private
	 */
	_registerVoidProxy() {
		if (this._voidProxy || !canvas?.interface) return;
		const proxy = new PIXI.Container();
		// No local geometry; skip transform work.
		proxy.updateTransform = () => {};
		// Render last within the interface group, above RegionLayer.
		proxy.zIndex = 1000;
		proxy.__sequencerOwner = this;
		proxy.render = (renderer) => this._renderAsVoid(renderer);
		canvas.interface.addChild(proxy);
		this._voidProxy = proxy;
	}

	/**
	 * Root render hook for the voidMesh proxy. Guards and dispatches
	 * to the subtree-walking renderer. Silent failure on error (the
	 * effect still renders in its primary layer).
	 *
	 * @param {PIXI.Renderer} renderer
	 * @private
	 */
	_renderAsVoid(renderer) {
		if (this._destroyed || this._isEnding) return;
		if (!this.renderable || !this.visible || this.worldAlpha <= 0) return;
		if (!this.constructor._sceneHasActiveRegionHighlights()) return;
		if (RenderOptimizations.enabled && this._isOutsideRenderTarget(renderer)) return;
		try {
			this._renderSubtreeAsVoid(renderer, this, null);
		} catch (err) {
			if (CONFIG.debug?.sequencer) {
				console.warn("Sequencer | voidProxy render error", err);
			}
		}
	}

	static _sceneHasActiveRegionHighlights() {
		const layer = canvas?.regions;
		if (!layer) return false;
		const placeables = layer.placeables;
		if (!placeables?.length) return false;
		for (let i = 0; i < placeables.length; i++) {
			const region = placeables[i];
			if (region?.visible && region?.renderable) return true;
		}
		return false;
	}

	_renderSubtreeAsVoid(renderer, displayObject, outerFilter) {
		if (!displayObject) return;
		if (!displayObject.renderable || !displayObject.visible) return;
		if ((displayObject.worldAlpha ?? 1) <= 0) return;

		const filters = displayObject.filters;
		const mask = displayObject._mask;

		let enabledFilters = null;
		if (filters?.length) {
			let anyDisabled = false;
			for (let i = 0; i < filters.length; i++) {
				if (!filters[i].enabled) { anyDisabled = true; break; }
			}
			if (anyDisabled) {
				const scratch = this._voidEnabledFilters ??= [];
				scratch.length = 0;
				for (let i = 0; i < filters.length; i++) {
					if (filters[i].enabled) scratch.push(filters[i]);
				}
				if (scratch.length) enabledFilters = scratch.slice();
			} else {
				enabledFilters = filters;
			}
		}

		const hasFilter = !!enabledFilters && enabledFilters.length > 0;
		const hasMask = !!mask && (!mask.isMaskData
			|| (mask.enabled && (mask.autoDetect || mask.type !== PIXI.MASK_TYPES.NONE)));
		const flush = hasFilter || hasMask;

		let pushedFilter = null;
		let priorFilterBlend;
		let priorBlurXBlend;
		let promoted = false;
		let nextOuterFilter = outerFilter;

		if (flush) renderer.batch.flush();
		if (hasFilter) {
			renderer.filter.push(displayObject, enabledFilters);
			const installed = renderer.filter.defaultFilterStack?.at?.(-1);
			const installedFilters = installed?.filters ?? enabledFilters;
			pushedFilter = installedFilters[installedFilters.length - 1];
			if (!outerFilter && pushedFilter) {
				priorFilterBlend = pushedFilter.blendMode;
				pushedFilter.blendMode = PIXI.BLEND_MODES.ERASE;
				// BlurFilter's blendMode only reaches its Y pass, and a
				// horizontal-only blur draws through the X pass alone.
				if (pushedFilter instanceof PIXI.BlurFilter) {
					priorBlurXBlend = pushedFilter.blurXFilter.blendMode;
					pushedFilter.blurXFilter.blendMode = PIXI.BLEND_MODES.ERASE;
				}
				promoted = true;
				nextOuterFilter = pushedFilter;
			}
		}
		if (hasMask) renderer.mask.push(displayObject, mask);

		const isMeshLike = typeof displayObject._render === "function"
			&& (displayObject.isSprite === true
				|| displayObject instanceof PIXI.Mesh
				|| displayObject instanceof PIXI.Graphics
				|| displayObject instanceof PIXI.Text);

		const shouldBlendLeaf = isMeshLike && !nextOuterFilter;
		let originalLeafBlend;
		if (shouldBlendLeaf) {
			originalLeafBlend = displayObject.blendMode;
			displayObject.blendMode = PIXI.BLEND_MODES.ERASE;
		}

		try {
			if (isMeshLike) {
				if (displayObject.cullable && typeof displayObject._renderWithCulling === "function") {
					displayObject._renderWithCulling(renderer);
				} else {
					displayObject._render(renderer);
				}
			}

			const children = displayObject.children;
			if (children?.length) {
				for (let i = 0, n = children.length; i < n; i++) {
					this._renderSubtreeAsVoid(renderer, children[i], nextOuterFilter);
				}
			}
		} finally {
			if (shouldBlendLeaf) displayObject.blendMode = originalLeafBlend;
			if (flush) {
				try { renderer.batch.flush(); } catch (_) { /* best-effort */ }
			}
			if (hasMask) {
				try { renderer.mask.pop(displayObject); } catch (_) { /* best-effort */ }
			}
			if (hasFilter) {
				try { renderer.filter.pop(); } catch (_) { /* best-effort */ }
			}
			// The filter composites during pop, so its ERASE blend has to
			// outlive the pop.
			if (promoted && pushedFilter) {
				pushedFilter.blendMode = priorFilterBlend;
				if (priorBlurXBlend !== undefined) {
					pushedFilter.blurXFilter.blendMode = priorBlurXBlend;
				}
			}
		}
	}

	/**
	 * Remove and destroy the voidMesh proxy if one was registered.
	 *
	 * @private
	 */
	_teardownVoidProxy() {
		const proxy = this._voidProxy;
		if (!proxy) return;
		this._voidProxy = null;
		try {
			if (proxy.parent) proxy.parent.removeChild(proxy);
			proxy.destroy({ children: false });
		} catch (err) {
			if (CONFIG.debug?.sequencer) {
				console.warn("Sequencer | voidProxy teardown error", err);
			}
		}
	}
};
