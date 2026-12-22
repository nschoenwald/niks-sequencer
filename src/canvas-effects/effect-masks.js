import * as canvaslib from "../lib/canvas-lib.js";
import MaskFilter from "../lib/filters/mask-filter.js";
import PluginsManager from "../utils/plugins-manager.js";

/**
 * Masks an effect with its `.mask()` documents and shapes, its mask shapes and the walls around it. Masks made from
 * documents follow their document.
 *
 * @param {CanvasEffect} effect
 * @param {object} hooksManager
 */
export function setupMasks(effect, hooksManager) {
	const { data } = effect;
	const masks = data.masks ?? [];
	const maskShapes = (data.shapes ?? []).filter((shape) => shape.isMask);

	if (!masks.length && !maskShapes.length && !data.constrainedByWalls) return;

	const maskFilter = MaskFilter.create();

	if (data.constrainedByWalls) {
		effect._setupWallMask(maskFilter);
	}

	for (const entry of masks) {
		if (entry && typeof entry === "object" && entry.__shape) {
			const shape = canvaslib.deserializeShape(entry.__shape);
			if (!shape) continue;
			const graphics = new PIXI.LegacyGraphics().beginFill().drawShape(shape).endFill();
			maskFilter.masks.push(addToStage(effect, graphics, "__rawShape-" + foundry.utils.randomID()));
			continue;
		}

		const doc = fromUuidSync(entry);
		if (!doc || doc.parent?.id !== data.sceneId) continue;

		if (doc.documentName === "Token" || doc.documentName === "Tile") {
			addMeshMask(effect, hooksManager, maskFilter, doc);
		} else {
			addDocumentMask(effect, hooksManager, maskFilter, doc);
		}
	}

	for (const shapeData of maskShapes) {
		const shape = canvaslib.createShape(shapeData);
		prepareGraphics(shape);
		effect.spriteContainer.addChild(shape);
		effect.shapes[shapeData?.name ?? "shape-" + foundry.utils.randomID()] = shape;
		maskFilter.masks.push(shape);
	}

	effect.sprite.filters.push(maskFilter);
}

function prepareGraphics(graphics) {
	graphics.cullable = true;
	graphics.custom = true;
	graphics.renderable = false;
	return graphics;
}

/** Mask graphics live on the stage, and are only rendered by the filter. The effect destroys them when it ends. */
function addToStage(effect, graphics, uuid) {
	prepareGraphics(graphics);
	graphics.uuid = uuid;
	canvas.stage.addChild(graphics);
	effect._stageMasks.push(graphics);
	return graphics;
}

/** Tokens and tiles mask with their own mesh, which is replaced when they are redrawn. */
function addMeshMask(effect, hooksManager, maskFilter, doc) {
	let currentMesh = doc.object?.mesh ?? null;
	if (currentMesh) maskFilter.masks.push(currentMesh);
	hooksManager.addHook(effect.uuid, "draw" + doc.documentName, (placeable) => {
		if (placeable.document !== doc) return;
		const newMesh = placeable.mesh;
		if (!newMesh || newMesh === currentMesh) return;
		const staleIndex = currentMesh ? maskFilter.masks.indexOf(currentMesh) : -1;
		if (staleIndex === -1) {
			maskFilter.masks.push(newMesh);
		} else {
			maskFilter.masks[staleIndex] = newMesh;
		}
		currentMesh = newMesh;
	}, { documentUuid: doc.uuid });
}

/** Regions, templates and drawings mask with a copy of their shape. */
function addDocumentMask(effect, hooksManager, maskFilter, doc) {
	const graphics = new PIXI.LegacyGraphics();
	if (!drawDocumentShape(effect, graphics, doc)) {
		graphics.destroy();
		return;
	}
	addToStage(effect, graphics, doc.uuid);
	graphics.obj = doc.object;
	maskFilter.masks.push(graphics);

	// The placeable's shape is only up to date a moment after its document
	const redraw = () => effect._setTimeout(() => {
		if (graphics.destroyed) return;
		drawDocumentShape(effect, graphics, doc);
	}, 100);
	for (const hook of PluginsManager.maskingHooks) {
		hooksManager.addHook(effect.uuid, hook, redraw);
	}
	hooksManager.addHook(effect.uuid, "update" + doc.documentName, redraw, { documentUuid: doc.uuid });
}

/**
 * Draws the current shape of a document, or keeps what is drawn if it has none.
 *
 * @returns {boolean} Whether it has a shape
 */
function drawDocumentShape(effect, graphics, doc) {
	const obj = doc.object;

	if (doc.documentName === "Region") {
		graphics.clear();
		// doc.polygons works without the placeable. Negative polygons (the inside of a ring, for example) are holes.
		for (const polygon of doc.polygons) {
			if (polygon.isPositive) {
				graphics.beginFill().drawShape(polygon).endFill();
			} else {
				graphics.beginHole().drawShape(polygon).endHole();
			}
		}
		return true;
	}

	const isDrawing = doc.documentName === "Drawing";
	if (!isDrawing && doc.documentName !== "MeasuredTemplate") return false;

	// Templates always have a placeable, but drawings on other levels don't
	let shape = obj?.shape?.geometry?.graphicsData?.[0]?.shape ?? obj?.shape;
	if (!shape && isDrawing) shape = canvaslib.create_drawing_mask_shape(doc);
	if (!shape) return false;
	shape = PluginsManager.masking({ effect, doc, obj, shape });
	if (!shape) return false;

	graphics.clear().beginFill().drawShape(shape).endFill();
	if (isDrawing) {
		const { x, y, shape: { width, height }, rotation } = doc;
		graphics.pivot.set(width / 2, height / 2);
		graphics.position.set(x + width / 2, y + height / 2);
		graphics.angle = rotation;
	} else {
		graphics.position.set(doc.x, doc.y);
	}
	return true;
}
