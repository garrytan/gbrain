// Shorten a Claude model identifier for display.
// "claude-sonnet-4-6" → "Sonnet 4.6"
export function shortModelName(model) {
  if (!model) return ""
  const match = model.match(/claude-(\w+)-(\d+)-(\d+)/)
  if (match) {
    const name = match[1].charAt(0).toUpperCase() + match[1].slice(1)
    return `${name} ${match[2]}.${match[3]}`
  }
  return model
}
