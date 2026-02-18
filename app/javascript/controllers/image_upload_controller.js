import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["input", "dropzone", "grid"]
  static values = { url: String, statusUrl: String, postId: String, renderedMediaUrl: String }

  connect() {
    this.setupDragDrop()
  }

  setupDragDrop() {
    const dz = this.dropzoneTarget
    ;["dragenter", "dragover", "dragleave", "drop"].forEach(e =>
      dz.addEventListener(e, ev => { ev.preventDefault(); ev.stopPropagation() })
    )
    ;["dragenter", "dragover"].forEach(e =>
      dz.addEventListener(e, () => dz.classList.add("drag-over"))
    )
    ;["dragleave", "drop"].forEach(e =>
      dz.addEventListener(e, () => dz.classList.remove("drag-over"))
    )
    dz.addEventListener("drop", e => this.handleDrop(e))
  }

  handleDrop(e) { this.uploadFiles(e.dataTransfer.files) }

  selectFiles(e) {
    this.uploadFiles(e.target.files)
    e.target.value = ""
  }

  clickDropzone() {
    this.inputTarget.click()
  }

  async uploadFiles(files) {
    for (const file of files) {
      if (!file.type.match(/^(image\/(jpeg|png|gif|webp)|video\/(mp4|quicktime|webm)|application\/pdf)$/)) {
        alert(`Invalid type: ${file.name}`)
        continue
      }
      const isPdf = file.type === "application/pdf"
      const isVideo = file.type.startsWith("video/")
      const maxSize = isPdf ? 50 * 1024 * 1024 : (isVideo ? 500 * 1024 * 1024 : 10 * 1024 * 1024)
      const maxLabel = isPdf ? "50MB" : (isVideo ? "500MB" : "10MB")
      if (file.size > maxSize) {
        alert(`Too large: ${file.name} (max ${maxLabel})`)
        continue
      }
      await this.uploadFile(file)
    }
  }

  async uploadFile(file) {
    // If no upload URL yet, request auto-save from parent controller
    if (!this.urlValue) {
      this.dispatch("needsSave", { detail: { file } })
      // Wait for URL to be set (auto_save_post_controller updates data attrs)
      const maxWait = 10000
      const start = Date.now()
      while (!this.urlValue && (Date.now() - start) < maxWait) {
        await new Promise(r => setTimeout(r, 200))
      }
      if (!this.urlValue) {
        alert("Failed to save post before upload. Please try again.")
        return
      }
    }

    const card = this.createUploadCard(file)
    this.gridTarget.insertBefore(card, this.gridTarget.firstChild)

    const formData = new FormData()
    formData.append("file", file)

    try {
      const xhr = new XMLHttpRequest()

      // Progress handler
      xhr.upload.addEventListener("progress", e => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 100)
          card.querySelector(".progress-bar").style.width = pct + "%"
          card.querySelector(".progress-text").textContent = pct + "%"
        }
      })

      const response = await new Promise((resolve, reject) => {
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(JSON.parse(xhr.responseText))
          } else {
            try {
              reject(new Error(JSON.parse(xhr.responseText).error || "Upload failed"))
            } catch {
              reject(new Error("Upload failed"))
            }
          }
        }
        xhr.onerror = () => reject(new Error("Network error"))

        xhr.open("POST", this.urlValue)
        xhr.setRequestHeader("X-CSRF-Token", document.querySelector("[name='csrf-token']").content)
        xhr.setRequestHeader("Accept", "application/json")
        xhr.send(formData)
      })

      // Upload complete, start polling for processing status
      this.updateCardForProcessing(card, response)
      this.pollStatus(card, response.id)

    } catch (error) {
      card.remove()
      alert(`Upload failed: ${error.message}`)
    }
  }

  createUploadCard(file) {
    const div = document.createElement("div")
    div.className = "upload-card"
    div.style.cssText = "text-align: center; min-width: 150px;"
    const isVideo = file.type.startsWith("video/")
    const isPdf = file.type === "application/pdf"

    if (isPdf) {
      div.innerHTML = `
        <div style="position: relative; display: inline-block;">
          <div style="width: 200px; height: 150px; background: var(--fog); border-radius: 4px; display: flex; flex-direction: column; align-items: center; justify-content: center; border: 1px solid var(--fog-dark); opacity: 0.7;">
            <svg style="width: 40px; height: 40px; color: #C62828;" fill="currentColor" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 2l5 5h-5V4zM6 20V4h6v6h6v10H6z"/></svg>
            <div style="font-size: 10px; color: var(--hills); margin-top: 4px;">${file.name.substring(0, 30)}</div>
          </div>
          <div style="position: absolute; bottom: 4px; left: 4px; right: 4px; height: 6px; background: rgba(0,0,0,0.3); border-radius: 3px;">
            <div class="progress-bar" style="height: 100%; width: 0%; background: #2E7D32; border-radius: 3px; transition: width 0.2s;"></div>
          </div>
        </div>
        <div class="progress-text" style="font-size: 11px; color: var(--hills); margin-top: 4px;">0%</div>
      `
    } else if (isVideo) {
      const videoUrl = URL.createObjectURL(file)
      div.innerHTML = `
        <div style="position: relative; display: inline-block;">
          <video class="preview-media" src="${videoUrl}" muted autoplay loop playsinline style="max-width: 200px; max-height: 150px; border-radius: 4px; opacity: 0.7;"></video>
          <div style="position: absolute; bottom: 4px; left: 4px; right: 4px; height: 6px; background: rgba(0,0,0,0.3); border-radius: 3px;">
            <div class="progress-bar" style="height: 100%; width: 0%; background: #2E7D32; border-radius: 3px; transition: width 0.2s;"></div>
          </div>
        </div>
        <div class="progress-text" style="font-size: 11px; color: var(--hills); margin-top: 4px;">0%</div>
      `
    } else {
      const reader = new FileReader()
      reader.onload = e => {
        const img = div.querySelector(".preview-media")
        if (img) img.src = e.target.result
      }
      reader.readAsDataURL(file)

      div.innerHTML = `
        <div style="position: relative; display: inline-block;">
          <img class="preview-media" style="max-width: 200px; max-height: 150px; border-radius: 4px; opacity: 0.7;">
          <div style="position: absolute; bottom: 4px; left: 4px; right: 4px; height: 6px; background: rgba(0,0,0,0.3); border-radius: 3px;">
            <div class="progress-bar" style="height: 100%; width: 0%; background: #2E7D32; border-radius: 3px; transition: width 0.2s;"></div>
          </div>
        </div>
        <div class="progress-text" style="font-size: 11px; color: var(--hills); margin-top: 4px;">0%</div>
      `
    }
    return div
  }

  updateCardForProcessing(card, data) {
    card.dataset.mediaId = data.id
    const progressBarParent = card.querySelector(".progress-bar")?.parentElement
    if (progressBarParent) progressBarParent.remove()
    card.querySelector(".progress-text").innerHTML = `
      <span class="status-text" style="color: var(--bridge);">${this.statusLabel(data.processing_status)}</span>
    `
    const preview = card.querySelector(".preview-media")
    if (preview) preview.style.opacity = "1"
  }

  async pollStatus(card, mediaId) {
    const statusUrl = this.statusUrlValue.replace("MEDIA_ID", mediaId)
    let attempts = 0
    const maxAttempts = 180 // 6 min max (video processing can be slow)

    const poll = async () => {
      attempts++
      try {
        const res = await fetch(statusUrl, {
          headers: { "Accept": "application/json" }
        })
        const data = await res.json()

        if (data.processing_status === "complete") {
          this.finalizeCard(card, data)
          return
        } else if (data.processing_status === "error") {
          const statusText = card.querySelector(".status-text")
          if (statusText) {
            statusText.textContent = "Error: " + (data.last_error || "Unknown")
            statusText.style.color = "red"
          }
          return
        } else if (attempts < maxAttempts) {
          const statusText = card.querySelector(".status-text")
          if (statusText) statusText.textContent = this.statusLabel(data.processing_status)
          setTimeout(poll, 2000)
        }
      } catch (e) {
        console.error("Poll error:", e)
        if (attempts < maxAttempts) setTimeout(poll, 2000)
      }
    }
    poll()
  }

  statusLabel(status) {
    const labels = {
      downloading: "Uploading...",
      downloaded: "Analyzing...",
      processing_ocr: "Running OCR...",
      processing_transcription: "Transcribing audio...",
      processing_pdf: "Processing PDF..."
    }
    return labels[status] || "Processing..."
  }

  async finalizeCard(card, data) {
    const mediaId = card.dataset.mediaId

    // Try AJAX fetch of server-rendered partial for full icon bar
    if (this.renderedMediaUrlValue) {
      try {
        const url = this.renderedMediaUrlValue.replace("MEDIA_ID", mediaId)
        const res = await fetch(url, {
          headers: { "Accept": "text/html", "X-Requested-With": "XMLHttpRequest" }
        })
        if (res.ok) {
          const html = await res.text()
          const tmp = document.createElement('div')
          tmp.innerHTML = html
          const newCard = tmp.firstElementChild
          if (newCard) {
            card.replaceWith(newCard)
          } else {
            card.outerHTML = html  // fallback
          }
          return
        }
      } catch (e) {
        console.warn("Failed to fetch rendered media, falling back:", e)
      }
    }

    // Fallback: build card client-side (original behavior + retry)
    this._buildFallbackCard(card, data, mediaId)
  }

  _buildFallbackCard(card, data, mediaId) {
    const csrfToken = document.querySelector("[name='csrf-token']").content
    const isVideo = data.media_type === "video"
    const displayUrl = isVideo ? (data.thumbnail_url || data.url) : data.url

    let textHtml = ""
    if (data.extracted_text) {
      const label = isVideo ? "Transcript" : "OCR"
      textHtml = `<div style="font-size: 10px; color: var(--water); max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${label}: ${data.extracted_text.substring(0, 40)}...</div>`
    }

    const retryBtn = this.renderedMediaUrlValue
      ? `<button type="button" style="font-size: 10px; color: var(--bridge); background: none; border: none; cursor: pointer; text-decoration: underline;" onclick="this.closest('[data-controller=image-upload]').__stimulus_controller?.finalizeCard(this.closest('.upload-card'), ${JSON.stringify(data)})">Retry icons</button>`
      : ""

    const fragment = document.createRange().createContextualFragment(`
      <form action="/admin/posts/${this.postIdValue}/set_featured_media?media_id=${mediaId}" method="post" style="background: none; border: none; padding: 0; cursor: pointer;">
        <input type="hidden" name="authenticity_token" value="${csrfToken}">
        <button type="submit" style="background: none; border: none; padding: 0; cursor: pointer;">
          <img src="${displayUrl}" style="max-width: 200px; max-height: 150px; border-radius: 4px; border: 1px solid var(--fog-dark);">
        </button>
      </form>
      <div style="font-size: 11px; color: var(--hills); margin-top: 4px;">
        ID:${mediaId}
        ${isVideo ? " &middot; Video" : (data.width && data.height ? ` &middot; ${data.width}x${data.height}` : "")}
        <span style="color: var(--bridge);">Uploaded</span>
        ${retryBtn}
      </div>
      ${textHtml}
    `)
    card.textContent = ''
    card.appendChild(fragment)
  }
}
