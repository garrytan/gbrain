# frozen_string_literal: true

# Root Access visual identity for AI-generated featured images: 8-bit pixel art
# with retro-computing nostalgia. Mirrors the structure of
# Outlets::GarrysList::ImageStyle.
#
# Prompt content lives in app/outlets/root_access/prompts/image_*.txt — edit
# those files to change how RA's featured images look.
module Outlets::RootAccess::ImageStyle
  PROMPTS_DIR = Rails.root.join("app/outlets/root_access/prompts")

  def self.key = "root_access"
  def self.generation_style_prompt = File.read(PROMPTS_DIR.join("image_generation.txt"))
  def self.concept_system_prompt(count:) = File.read(PROMPTS_DIR.join("image_concept_system.txt")).gsub("{{count}}", count.to_s)
  def self.fast_critical_line = File.read(PROMPTS_DIR.join("image_fast_critical.txt")).chomp
end
