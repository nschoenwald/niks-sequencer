import CONSTANTS from "../constants.js"
import { debug, effects_hidden_on_client } from "../lib/lib.js"
import SpritesheetPreparer from "./sequencer-spritesheet-preparer.js"

const SequencerFileCache = {
  /** @type {Map<string, { blob: Blob }>} */
  _videos: new Map(),
  /** @type {Map<string, Promise<{ duration: number, width: number, height: number } | null>>} */
  _videoMetadata: new Map(),
  _preloadedFiles: new Set(),
  _totalCacheSize: 0,
  _validTypes: ["video/webm", "video/x-webm", "application/octet-stream", "binary/octet-stream"],
  /** @type {Map<string, PIXI.Spritesheet>} */
  _spritesheets: new Map(),
  /** @type {Map<string, Promise<{spritesheet: PIXI.Spritesheet, scale: number}> | null>} */
  _generateSpritesheetJobs: new Map(),

  /** @type {Promise<import("../lib/spritesheets/SpritesheetGenerator.js").SpritesheetGenerator> | null} */
  _spritesheetGenerator: null,
  /** Spritesheets being made right now for effects on screen (background preparation waits for them) */
  _activeSpritesheetJobs: 0,

  /**
   *
   * @param {string} inSrc
   * @returns {Promise<Blob>} the video blob
   */
  async loadVideo(inSrc) {
    let entry = this._videos.get(inSrc)
    if (!entry) {
      const blob = await fetch(inSrc, {
        mode: "cors",
        credentials: "same-origin",
      })
        .then((r) => r.blob())
        .catch((err) => {
          console.error(err)
        })

      if (this._validTypes.indexOf(blob?.type) === -1) return false

      while (this._totalCacheSize + blob.size > 524288000 && this._videos.size > 0) {
        const oldSrc = this._videos.keys().next().value
        this._totalCacheSize -= this._videos.get(oldSrc).blob.size
        this._preloadedFiles.delete(oldSrc)
        this._videos.delete(oldSrc)
      }

      this._totalCacheSize += blob.size
      this._preloadedFiles.add(inSrc)
      entry = { blob }
      this._videos.set(inSrc, entry)
    } else {
      this._videos.delete(inSrc)
      this._videos.set(inSrc, entry)
    }

    return entry.blob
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
   * @return {Promise<PIXI.Spritesheet | undefined>} the compiled spritesheet or
   * undefined if it cannot be generated
   */
  async requestCompiledSpritesheet(inSrc, { minimumScale }) {
    if (!inSrc.toLowerCase().endsWith(".webm")) {
      return
    }
    // Recorded even where this client keeps videos, so the other clients still prepare the file.
    SpritesheetPreparer.noteUsed(inSrc)
    // Per client: spritesheets keep every frame in GPU memory; with little VRAM, playing the video is the better trade.
    // Clients that don't draw effects (Enable Effects off, Photosensitive Mode) never convert either.
    if (!SpritesheetPreparer.conversionEnabled()) {
      return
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
    if (!job) {
      this._activeSpritesheetJobs++
      job = new Promise(async (resolve) => {
        const timeStart = Date.now()

        debug(
          `Spritesheets | generating ${inSrc}. Required scale ${minimumScale}`,
        )
        const blob = await this.loadVideo(inSrc)
        const buffer = await blob.arrayBuffer()
        /** @type {PIXI.Spritesheet | null} */
        let spritesheet = null
        let scale = 1
        try {
          const result = await generator.spritesheetFromBuffer({
            buffer,
            id: inSrc,
            minimumScale,
          })
          spritesheet = result.spritesheet
          scale = result.scale
        } catch (error) {
          console.warn(error)
          resolve(null)
          return
        }
        const w = spritesheet.baseTexture.width
        const h = spritesheet.baseTexture.height
        const megaBytes =
          Math.round(
            spritesheet.baseTexture.resource._levelBuffers.reduce(
              (acc, cur) => acc + cur.levelBuffer.byteLength,
              0,
            ) / 100_000,
          ) / 10
        const time = Math.round((Date.now() - timeStart) / 100) / 10
        debug(
          `Spritesheets | ${inSrc} generated in ${time}s. ${w}x${h} ${megaBytes}mb`,
        )
        resolve({ spritesheet, scale })
      }).finally(() => {
        this._activeSpritesheetJobs--
      })
      this._generateSpritesheetJobs.set(inSrc, job)
    }

    const result = await job
    if (result && result.scale < minimumScale) {
      debug(
        `Spritesheets | ${inSrc} minimum scale of ${minimumScale} requested but only scale ${result.scale} is available`,
      )
      return undefined
    }
    return result?.spritesheet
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
    this._spritesheets.delete(inSrc)
    /** @type {PIXI.Spritesheet} */
    const sheet = existingSheetRef[0]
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
