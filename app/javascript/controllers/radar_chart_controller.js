import { Controller } from "@hotwired/stimulus"

// Renders an SVG radar/spider chart from JSON data attributes.
//
// Usage:
//   <div data-controller="radar-chart"
//        data-radar-chart-axes-value='["Source Selection","Language Loading",...]'
//        data-radar-chart-values-value='[75, 33, 67, ...]'
//        data-radar-chart-size-value="340"
//        data-radar-chart-color-value="#C62828"
//        data-radar-chart-fill-opacity-value="0.15"
//        data-radar-chart-label-value="Bias">
//   </div>
//
// For overlay (multiple datasets on one chart):
//   data-radar-chart-overlay-value='[{"label":"Writer A","values":[75,33,...],"color":"#C62828"},...]'
//
export default class extends Controller {
  static values = {
    axes: Array,      // axis labels
    values: Array,    // 0-100 per axis (single dataset)
    overlay: Array,   // [{label, values, color}] for multi-dataset
    size: { type: Number, default: 340 },
    color: { type: String, default: "#C62828" },
    fillOpacity: { type: String, default: "0.15" },
    label: String,
  }

  connect() {
    this.render()
  }

  render() {
    const { axes, size } = this
    if (!axes.length) return

    const labelPadding = 80 // generous space for labels outside the chart
    const cx = size / 2
    const cy = size / 2
    const radius = (size / 2) - labelPadding
    const n = axes.length
    const angleStep = (2 * Math.PI) / n
    // Start from top (-PI/2)
    const startAngle = -Math.PI / 2

    let svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg" style="font-family: 'Source Sans 3', sans-serif;">`

    // Grid rings (25, 50, 75, 100)
    const rings = [25, 50, 75, 100]
    rings.forEach(pct => {
      const r = (pct / 100) * radius
      const points = []
      for (let i = 0; i < n; i++) {
        const angle = startAngle + i * angleStep
        points.push(`${cx + r * Math.cos(angle)},${cy + r * Math.sin(angle)}`)
      }
      svg += `<polygon points="${points.join(" ")}" fill="none" stroke="#e5e7eb" stroke-width="0.5"/>`
    })

    // Axis lines
    for (let i = 0; i < n; i++) {
      const angle = startAngle + i * angleStep
      const x2 = cx + radius * Math.cos(angle)
      const y2 = cy + radius * Math.sin(angle)
      svg += `<line x1="${cx}" y1="${cy}" x2="${x2}" y2="${y2}" stroke="#e5e7eb" stroke-width="0.5"/>`
    }

    // Data polygons
    const datasets = this.getDatasets()
    datasets.forEach(ds => {
      const points = []
      for (let i = 0; i < n; i++) {
        const angle = startAngle + i * angleStep
        const val = Math.min(100, Math.max(0, ds.values[i] || 0))
        const r = (val / 100) * radius
        points.push(`${cx + r * Math.cos(angle)},${cy + r * Math.sin(angle)}`)
      }
      svg += `<polygon points="${points.join(" ")}" fill="${ds.color}" fill-opacity="${ds.fillOpacity || this.fillOpacityValue}" stroke="${ds.color}" stroke-width="1.5" stroke-opacity="0.8"/>`

      // Data points
      for (let i = 0; i < n; i++) {
        const angle = startAngle + i * angleStep
        const val = Math.min(100, Math.max(0, ds.values[i] || 0))
        const r = (val / 100) * radius
        const x = cx + r * Math.cos(angle)
        const y = cy + r * Math.sin(angle)
        svg += `<circle cx="${x}" cy="${y}" r="2.5" fill="${ds.color}" stroke="white" stroke-width="1"/>`
      }
    })

    // Axis labels
    for (let i = 0; i < n; i++) {
      const angle = startAngle + i * angleStep
      const labelR = radius + 14
      const x = cx + labelR * Math.cos(angle)
      const y = cy + labelR * Math.sin(angle)

      // Text anchor based on position
      let anchor = "middle"
      if (Math.cos(angle) > 0.1) anchor = "start"
      else if (Math.cos(angle) < -0.1) anchor = "end"

      let dy = "0.35em"
      if (Math.sin(angle) < -0.5) dy = "-0.2em"
      else if (Math.sin(angle) > 0.5) dy = "0.9em"

      const label = this.formatLabel(axes[i])
      svg += `<text x="${x}" y="${y}" text-anchor="${anchor}" dy="${dy}" fill="#4b5563" font-size="12" font-weight="500">${label}</text>`
    }

    // Legend for overlays
    if (datasets.length > 1) {
      let ly = size - 10
      datasets.forEach((ds, idx) => {
        const lx = 10
        svg += `<rect x="${lx}" y="${ly - 10 + idx * 16}" width="10" height="10" rx="2" fill="${ds.color}" fill-opacity="0.6"/>`
        svg += `<text x="${lx + 14}" y="${ly - 1 + idx * 16}" fill="#4b5563" font-size="11">${ds.label}</text>`
      })
    }

    svg += "</svg>"
    this.element.innerHTML = svg
  }

  get axes() {
    return this.axesValue || []
  }

  get size() {
    return this.sizeValue
  }

  getDatasets() {
    if (this.hasOverlayValue && this.overlayValue.length > 0) {
      return this.overlayValue.map(d => ({
        label: d.label,
        values: d.values,
        color: d.color,
        fillOpacity: d.fill_opacity || this.fillOpacityValue
      }))
    }
    return [{
      label: this.labelValue || "",
      values: this.valuesValue || [],
      color: this.colorValue,
      fillOpacity: this.fillOpacityValue
    }]
  }

  formatLabel(key) {
    // Convert snake_case to Title Case
    return key.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase())
  }
}
