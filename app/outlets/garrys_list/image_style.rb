# frozen_string_literal: true

# Garry's List visual identity for AI-generated featured images: atmospheric
# surrealism with painterly textures, prestige-magazine cover energy.
#
# Prompt content lives in app/outlets/garrys_list/prompts/image_*.txt — edit
# those files to change how GL's featured images look. The text in those files
# is verbatim what lived inline in ImageGenerationService and
# ImageConceptService before per-newsroom styling existed.
module Outlets::GarrysList::ImageStyle
  PROMPTS_DIR = Rails.root.join("app/outlets/garrys_list/prompts")

  def self.key = "garrys_list"
  def self.generation_style_prompt = File.read(PROMPTS_DIR.join("image_generation.txt"))
  def self.concept_system_prompt(count:) = File.read(PROMPTS_DIR.join("image_concept_system.txt")).gsub("{{count}}", count.to_s)
  def self.fast_critical_line = File.read(PROMPTS_DIR.join("image_fast_critical.txt")).chomp
end
