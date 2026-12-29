import CONSTANTS from "../constants.js"
import { debug, effects_hidden_on_client } from "../lib/lib.js"
import SpritesheetPreparer from "./sequencer-spritesheet-preparer.js"

const SequencerFileCache = {
  /** @type {Map<string, { blob: Blob }>} */
  _videos: new Map(),
  /** @type {Map<string, Promise<Blob | false>>} Downloads in progress, so the same file isn't loaded twice */
  _videoLoads: new Map(),
  /** @type {Map<string, Promise<{ duration: number, width: number, height: number } | null>>} */
  _videoMetadata: new Map(),
  _preloadedFiles: new Set(),
  _totalCacheSize: 0,
  _validTypes: ["video/webm", "video/x-webm", "application/octet-stream", "binary/octet-stream"],
  /** @type {Map<string, PIXI.Spritesheet>} */
  _spritesheets: new Map(),
  /** @type {Map<string, Promise<{spritesheet: PIXI.Spritesheet, scale: number}> | null>} */
  _generateSpritesheetJobs: new Map(),
  /** Files whose job in _generateSpritesheetJobs only reads the browser cache (one-shot effects) */
  _cacheOnlyJobs: new Set(),
  /** @type {Map<string, number>} scale of each loaded spritesheet, kept for the warm cache */
  _spritesheetScales: new Map(),
  /**
   * Spritesheets no effect uses any more, newest last. Their GPU texture is freed, but the compressed data stays in
   * RAM, so the next effect with the same file only uploads it again (no video decoding, no transcoding).
   * @type {Map<string, { sheet: PIXI.Spritesheet, scale: number, bytes: number }>}
   */
  _warmSpritesheets: new Map(),
  _warmSpritesheetBytes: 0,
  /** RAM the warm spritesheets may use, in bytes */
  WARM_SPRITESHEET_BUDGET: 256 * 1024 * 1024,

  /** @type {Promise<import("../lib/spritesheets/SpritesheetGenerator.js").SpritesheetGenerator> | null} */
  _spritesheetGenerator: null,
  /** Spritesheets being made right now for effects on screen (background preparation waits for them) */
  _activeSpritesheetJobs: 0,

  /**
   *
   * @param {string} inSrc
   * @returns {Promise<Blob | false>} the video blob, or false if it can't be loaded
   */
  async loadVideo(inSrc) {
    const entry = this._videos.get(inSrc)
    if (entry) {
      // Most recently used goes last
      this._videos.delete(inSrc)
      this._videos.set(inSrc, entry)
      return entry.blob
    }

    let load = this._videoLoads.get(inSrc)
    if (!load) {
      load = this._downloadVideo(inSrc).finally(() => this._videoLoads.delete(inSrc))
      this._videoLoads.set(inSrc, load)
    }
    return load
  },

  /**
   * @param {string} inSrc
   * @returns {Promise<Blob | false>}
   */
  async _downloadVideo(inSrc) {
    let blob
    try {
      const response = await fetch(inSrc, { mode: "cors", credentials: "same-origin" })
      if (!response.ok) {
        console.error(`Sequencer | Failed to load ${inSrc}: ${response.status} ${response.statusText}`)
        return false
      }
      blob = await response.blob()
    } catch (err) {
      console.error(err)
      return false
    }

    if (!this._validTypes.includes(blob.type)) return false

    while (this._totalCacheSize + blob.size > 524288000 && this._videos.size > 0) {
      const oldSrc = this._videos.keys().next().value
      this._totalCacheSize -= this._videos.get(oldSrc).blob.size
      this._preloadedFiles.delete(oldSrc)
      this._videos.delete(oldSrc)
    }

    this._totalCacheSize += blob.size
    this._preloadedFiles.add(inSrc)
    this._videos.set(inSrc, { blob })
    return blob
  },

  /**
   * Reads only a video's length and size from the start of the file, without downloading it into the cache.
   * Used on clients that don't draw effects, where an effect needs its duration but never shows a frame.
   * Resolves to null when the browser can't tell (no duration in the header, or the file fails to load), so callers
   * fall back to the full download. Results are kept for the session.
   *
   * @param {string} inSrc
   * @returns {Promise<{ duration: number, width: number, height: number } | null>}
   */
  loadVideoMetadata(inSrc) {
    let pending = this._videoMetadata.get(inSrc)
    if (pending) return pending
    pending = new Promise((resolve) => {
      const video = document.createElement("video")
      let timeout = null
      const finish = (result) => {
        clearTimeout(timeout)
        video.onloadedmetadata = null
        video.onerror = null
        video.removeAttribute("src")
        video.load()
        resolve(result)
      }
      video.preload = "metadata"
      video.muted = true
      video.onloadedmetadata = () => {
        const { duration, videoWidth: width, videoHeight: height } = video
        const valid = Number.isFinite(duration) && duration > 0 && width > 0 && height > 0
        finish(valid ? { duration, width, height } : null)
      }
      video.onerror = () => finish(null)
      timeout = setTimeout(() => finish(null), 20000)
      video.src = inSrc
    })
    // A failed read may work later (network); only successes stay cached.
    pending.then((result) => {
      if (!result) this._videoMetadata.delete(inSrc)
    })
    this._videoMetadata.set(inSrc, pending)
    return pending
  },

  /** @param {string} inSrc */
  hasCachedVideo(inSrc) {
    return this._videos.has(inSrc)
  },

  srcExists(inSrc) {
    if (this._preloadedFiles.has(inSrc)) {
      return true
    }
    return foundry.utils.srcExists(inSrc)
  },

  async loadFile(inSrc, preload = false) {
    if (inSrc.toLowerCase().endsWith(".webm")) {
      // Clients that don't draw effects only read the header when the effect plays; preloading the video is wasted.
      if (preload && effects_hidden_on_client()) return true
      let blob = await this.loadVideo(inSrc)
      if (!blob) return false
      this._preloadedFiles.add(inSrc)
      if (preload) return true
      return get_video_texture(blob)
    } else if (foundry.audio.AudioHelper.hasAudioExtension(inSrc)) {
      try {
        const audio = await foundry.audio.AudioHelper.preloadSound(inSrc)
        if (audio) {
          this._preloadedFiles.add(inSrc)
        }
        return audio
      } catch (err) {
        console.error(`Failed to load audio: ${inSrc}`)
        return false
      }
    }

    const texture = await foundry.canvas.loadTexture(inSrc)
    if (texture) {
      this._preloadedFiles.add(inSrc)
    }
    return texture
  },

  /**
   * @param {string} inSrc
   * @param {Object} options
   * @param {number} options.minimumScale
   * @param {boolean} [options.cacheOnly]  One-shot effects: only use a spritesheet that was prepared before (browser
   *   cache) or is still loaded or warm. Never converts: a conversion takes longer than the effect lasts.
   * @return {Promise<PIXI.Spritesheet | undefined>} the compiled spritesheet or
   * undefined if it cannot be generated. It holds a reference: give it back with unloadSpritesheet()
   */
  async requestCompiledSpritesheet(inSrc, { minimumScale, cacheOnly = false }) {
    if (!inSrc.toLowerCase().endsWith(".webm")) {
      return
    }
    // Recorded even where this client keeps videos, so the other clients still prepare the file.
    // One-shot effects aren't recorded: modules list the ones worth preparing (sequencer.collectSpritesheetFiles).
    if (!cacheOnly) SpritesheetPreparer.noteUsed(inSrc)
    // Per client: spritesheets keep every frame in GPU memory; with little VRAM, playing the video is the better trade.
    // Clients that don't draw effects (Enable Effects off, Photosensitive Mode) never convert either.
    if (!SpritesheetPreparer.conversionEnabled()) {
      return
    }
    const warm = this._takeWarmSpritesheet(inSrc)
    if (warm) {
      this._generateSpritesheetJobs.set(inSrc, Promise.resolve(warm))
      this._cacheOnlyJobs.delete(inSrc)
    }
    if (this._spritesheetGenerator == null) {
      this._spritesheetGenerator = import(
        "../lib/spritesheets/SpritesheetGenerator.js"
      ).then((m) => m.SpritesheetGenerator.create())
    }
    const generator = await this._spritesheetGenerator
    if (!generator) {
      return
    }
    let job = this._generateSpritesheetJobs.get(inSrc)
    // A looping effect must not settle for a cache-only job that finds nothing: wait for it, then convert.
    if (job && !cacheOnly && this._cacheOnlyJobs.has(inSrc)) {
      if (await job) {
        // Found in the cache: as good as a conversion.
        this._cacheOnlyJobs.delete(inSrc)
      } else {
        job = this._generateSpritesheetJobs.get(inSrc)
        if (this._cacheOnlyJobs.has(inSrc)) job = undefined
      }
    }
    if (!job && cacheOnly) {
      this._activeSpritesheetJobs++
      this._cacheOnlyJobs.add(inSrc)
      job = this._readCachedSpritesheet(generator, inSrc, minimumScale).finally(() => {
        this._activeSpritesheetJobs--
      })
      this._generateSpritesheetJobs.set(inSrc, job)
      job.then((result) => {
        // Nothing prepared yet: forget the job, so a later effect checks again (preparation may have run since).
        if (!result && this._generateSpritesheetJobs.get(inSrc) === job) {
          this._generateSpritesheetJobs.delete(inSrc)
          this._cacheOnlyJobs.delete(inSrc)
        }
      })
    }
    if (!job) {
      this._activeSpritesheetJobs++
      job = this._generateSpritesheet(generator, inSrc, minimumScale).finally(() => {
        this._activeSpritesheetJobs--
      })
      this._generateSpritesheetJobs.set(inSrc, job)
      job.catch(() => {
        // The video couldn't be loaded, which may work next time
        if (this._generateSpritesheetJobs.get(inSrc) === job) this._generateSpritesheetJobs.delete(inSrc)
      })
    }

    let result = null
    try {
      result = await job
    } catch (error) {
      debug(`Spritesheets | ${error.message}`)
      return undefined
    }
    if (!result) return undefined
    if (result.scale < minimumScale) {
      debug(
        `Spritesheets | ${inSrc} minimum scale of ${minimumScale} requested but only scale ${result.scale} is available`,
      )
      // Wait for the other effects that asked for it. If it is of no use to any of them, don't keep it in GPU memory.
      setTimeout(() => this._releaseUnusedSpritesheet(inSrc, job, result))
      return undefined
    }
    result.used = true
    // Take the reference now: another effect with this file could end before the caller gets to it, and free the
    // spritesheet. The caller gives it back with unloadSpritesheet().
    this.registerSpritesheet(inSrc, result.spritesheet)
    return result.spritesheet
  },

  /**
   * @param {string} inSrc
   * @param {Promise} job
   * @param {{ spritesheet: PIXI.Spritesheet, scale: number, used?: boolean }} result
   */
  _releaseUnusedSpritesheet(inSrc, job, result) {
    if (result.used || this._spritesheets.has(inSrc) || this._generateSpritesheetJobs.get(inSrc) !== job) return
    this._generateSpritesheetJobs.delete(inSrc)
    this._cacheOnlyJobs.delete(inSrc)
    if (!this._keepWarm(inSrc, result.spritesheet)) this._destroySpritesheet(inSrc, result.spritesheet)
  },

  /**
   * @param {import("../lib/spritesheets/SpritesheetGenerator.js").SpritesheetGenerator} generator
   * @param {string} inSrc
   * @param {number} minimumScale
   * @returns {Promise<{ spritesheet: PIXI.Spritesheet, scale: number } | null>} null if it can't be converted. Throws
   *   if the video can't be loaded.
   */
  async _generateSpritesheet(generator, inSrc, minimumScale) {
    const timeStart = Date.now()
    debug(`Spritesheets | generating ${inSrc}. Required scale ${minimumScale}`)
    const blob = await this.loadVideo(inSrc)
    if (!blob) throw new Error(`${inSrc} could not be loaded`)
    const buffer = await blob.arrayBuffer()
    try {
      const { spritesheet, scale } = await generator.spritesheetFromBuffer({ buffer, id: inSrc, minimumScale })
      const { width, height, resource } = spritesheet.baseTexture
      const bytes = resource._levelBuffers.reduce((acc, cur) => acc + cur.levelBuffer.byteLength, 0)
      const time = Math.round((Date.now() - timeStart) / 100) / 10
      debug(`Spritesheets | ${inSrc} generated in ${time}s. ${width}x${height} ${Math.round(bytes / 100_000) / 10}mb`)
      this._spritesheetScales.set(inSrc, scale)
      return { spritesheet, scale }
    } catch (error) {
      console.warn(error)
      return null
    }
  },

  /**
   * One-shot effects: loads the spritesheet only if background preparation (or an earlier looping effect) already put
   * it in the browser cache. The video is in memory anyway, because the effect starts playing it.
   * @param {import("../lib/spritesheets/SpritesheetGenerator.js").SpritesheetGenerator} generator
   * @param {string} inSrc
   * @param {number} minimumScale
   * @returns {Promise<{ spritesheet: PIXI.Spritesheet, scale: number } | null>}
   */
  async _readCachedSpritesheet(generator, inSrc, minimumScale) {
    try {
      if (!(await generator.isCached(inSrc))) return null
      const blob = await this.loadVideo(inSrc)
      if (!blob) return null
      const buffer = await blob.arrayBuffer()
      const timeStart = Date.now()
      const result = await generator.spritesheetFromBuffer({ buffer, id: inSrc, minimumScale, cacheOnly: true })
      this._spritesheetScales.set(inSrc, result.scale)
      debug(`Spritesheets | ${inSrc} read from the cache for a one-shot effect in ${Date.now() - timeStart}ms`)
      return result
    } catch (error) {
      // "Not prepared" (the file changed since it was prepared) or a stopped worker: the effect stays a video.
      debug(`Spritesheets | ${inSrc} not used for a one-shot effect: ${error}`)
      return null
    }
  },

  /**
   * @param {string} inSrc
   * @returns {{ spritesheet: PIXI.Spritesheet, scale: number } | null}
   */
  _takeWarmSpritesheet(inSrc) {
    const entry = this._warmSpritesheets.get(inSrc)
    if (!entry) return null
    this._warmSpritesheets.delete(inSrc)
    this._warmSpritesheetBytes -= entry.bytes
    this._spritesheetScales.set(inSrc, entry.scale)
    return { spritesheet: entry.sheet, scale: entry.scale }
  },

  /**
   * Keeps an unused spritesheet's compressed data in RAM and frees its GPU texture. PIXI uploads it again when an
   * effect draws it.
   * @param {string} inSrc
   * @param {PIXI.Spritesheet} sheet
   * @returns {boolean} false if it can't be kept (then the caller destroys it)
   */
  _keepWarm(inSrc, sheet) {
    // Only spritesheets made here (conversion or browser cache). Pre-made ones come from PIXI.Assets, which would hand
    // out the same object again while it sits here.
    if (!this._spritesheetScales.has(inSrc)) return false
    const baseTexture = sheet?.baseTexture
    const levels = baseTexture?.resource?._levelBuffers
    if (!baseTexture || baseTexture.destroyed || !Array.isArray(levels) || sheet.linkedSheets?.length) return false
    const bytes = levels.reduce((acc, level) => acc + (level.levelBuffer?.byteLength ?? 0), 0)
    if (!bytes || bytes > this.WARM_SPRITESHEET_BUDGET) return false
    baseTexture.dispose()
    this._warmSpritesheets.set(inSrc, { sheet, scale: this._spritesheetScales.get(inSrc) ?? 1, bytes })
    this._warmSpritesheetBytes += bytes
    while (this._warmSpritesheetBytes > this.WARM_SPRITESHEET_BUDGET && this._warmSpritesheets.size) {
      const [oldSrc, oldEntry] = this._warmSpritesheets.entries().next().value
      this._warmSpritesheets.delete(oldSrc)
      this._warmSpritesheetBytes -= oldEntry.bytes
      this._destroySpritesheet(oldSrc, oldEntry.sheet)
    }
    return true
  },

  /** Drops all warm spritesheets (frees their RAM). */
  clearWarmSpritesheets() {
    for (const [src, entry] of this._warmSpritesheets) this._destroySpritesheet(src, entry.sheet)
    this._warmSpritesheets.clear()
    this._warmSpritesheetBytes = 0
  },

  registerSpritesheet(inSrc, inSpriteSheet) {
    const existingSheetRef = this._spritesheets.get(inSrc)
    if (existingSheetRef) {
      existingSheetRef[1] += 1
    } else {
      this._spritesheets.set(inSrc, [inSpriteSheet, 1])
    }
  },

  /**
   *
   * @param {string} inSrc
   * @returns {void}
   */
  async unloadSpritesheet(inSrc) {
    const existingSheetRef = this._spritesheets.get(inSrc)
    if (!existingSheetRef) {
      console.error("trying to unlaod spritesheet that was not loaded:", inSrc)
      return
    }
    existingSheetRef[1] -= 1
    if (existingSheetRef[1] > 0) {
      return
    }
    this._generateSpritesheetJobs.delete(inSrc)
    this._cacheOnlyJobs.delete(inSrc)
    this._spritesheets.delete(inSrc)
    /** @type {PIXI.Spritesheet} */
    const sheet = existingSheetRef[0]
    if (this._keepWarm(inSrc, sheet)) return
    return this._destroySpritesheet(inSrc, sheet)
  },

  /**
   * @param {string} inSrc
   * @param {PIXI.Spritesheet} sheet
   */
  async _destroySpritesheet(inSrc, sheet) {
    // A newer load of the same file may have registered a different sheet meanwhile; the scale is per file.
    if (!this._spritesheets.has(inSrc)) this._spritesheetScales.delete(inSrc)
    const relatedPacks = sheet.data?.meta?.related_multi_packs ?? []
    const relatedSheets = sheet.linkedSheets
    // const packsSize = Math.max(relatedPacks.length, relatedSheets.length)
    // clean up related sheets starting with the last (leaf)

    const cacheKeys = [
      get_sheet_image_url(inSrc, sheet),
      foundry.utils.getRoute(inSrc),
    ]
    await PIXI.Assets.unload(cacheKeys.filter((src) => !!src))
		if (sheet.textures) {
			Object.values(sheet.textures).forEach((t) => t.destroy())
		}
    sheet.baseTexture?.destroy()
  },
}

/**
 * @param {PIXI.Spritesheet} sheet
 */
function get_sheet_image_url(inSrc, sheet) {
  const imageName = sheet?.data?.meta?.image
  if (!imageName) {
    return
  }
  const srcPrefix = inSrc.split("/").slice(0, -1).join("/")
  const sheetSrc = `${srcPrefix}/${imageName}`
  return foundry.utils.getRoute(sheetSrc)
}
function get_sheet_source_url(inSrc, sheetFilename) {
  const srcPrefix = inSrc.split("/").slice(0, -1).join("/")
  const sheetSrc = `${srcPrefix}/${sheetFilename}`
  return foundry.utils.getRoute(sheetSrc)
}

// TODO: video base textures need to be cleaned up...
// We should introduce manual reference counting like with spritesheet textures.
async function get_video_texture(inBlob) {
  return new Promise(async (resolve, reject) => {
    const video = document.createElement("video")
    video.preload = "auto"
    video.crossOrigin = "anonymous"
    video.controls = true
    video.autoplay = false
    video.autoload = true
    video.muted = true
    video.src = URL.createObjectURL(inBlob)

    let canplay = true
    video.oncanplay = async () => {
      if (!canplay) return
      canplay = false

      video.height = video.videoHeight
      video.width = video.videoWidth

      const baseTexture = PIXI.BaseTexture.from(video, {
        resourceOptions: { autoPlay: false },
      })

      if (game.settings.get(CONSTANTS.MODULE_NAME, "enable-fix-pixi")) {
        baseTexture.alphaMode = PIXI.ALPHA_MODES.PREMULTIPLIED_ALPHA
      }

      const texture = new PIXI.Texture(baseTexture)

      resolve(texture)
      video.oncanplay = null
    }

    video.onerror = () => {
      URL.revokeObjectURL(video.src)
      reject()
    }
  })
}

export default SequencerFileCache
