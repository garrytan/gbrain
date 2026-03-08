# frozen_string_literal: true

# Pure Ruby. Converts WritingVoice voice_dna JSONB into prompt-ready prose text.
# Must produce token-comparable output to GarryVoiceConcern methods for eval parity.
#
# Usage:
#   VoiceDnaRenderer.render(writing_voice.voice_dna)
#   # => "## How Garry Actually Sounds\n\n**Core Energy**: Direct, high-momentum..."
class VoiceDnaRenderer
  # Render voice_dna hash into prompt-ready prose (matches GarryVoiceConcern#voice_dna format)
  def self.render(voice_dna)
    return "" if voice_dna.blank?
    new(voice_dna.deep_stringify_keys).render
  end

  def initialize(dna)
    @dna = dna
  end

  def render
    parts = []
    parts << "## How #{author_name} Actually Sounds"
    parts << ""

    if @dna["core_energy"].present?
      parts << "**Core Energy**: #{@dna['core_energy']}"
      parts << ""
    end

    if @dna["tonal_signature"].present?
      parts << "**Tonal Signature**: #{@dna['tonal_signature']}"
      parts << ""
    end

    if @dna["rhythm"].present?
      parts << "**Rhythm**: #{@dna['rhythm']}"
      parts << ""
    end

    if @dna["hates"].present?
      parts << "**What You Hate**:"
      Array.wrap(@dna["hates"]).each { |h| parts << "- #{h}" }
      parts << ""
    end

    if @dna["does"].present?
      parts << "**What You Do**:"
      Array.wrap(@dna["does"]).each { |d| parts << "- #{d}" }
      parts << ""
    end

    if @dna["signature_phrases"].present?
      parts << "**Phrases That Sound Like #{author_name}**:"
      Array.wrap(@dna["signature_phrases"]).each { |p| parts << "- \"#{p}\"" }
      parts << ""
    end

    if @dna["anti_patterns"].present?
      parts << "**What NOT To Sound Like**:"
      Array.wrap(@dna["anti_patterns"]).each { |a| parts << "- #{a}" }
      parts << ""
    end

    parts.join("\n")
  end

  private

  def author_name
    @dna["author_name"] || "the Author"
  end
end
