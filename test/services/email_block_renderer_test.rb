require "test_helper"

class EmailBlockRendererTest < ActiveSupport::TestCase
  def ai_block
    { "id" => "a1", "type" => "ai", "instructions" => "x" }
  end

  def render(blocks, ai_body: "Body text.", first_name: "Jane")
    EmailBlockRenderer.new(blocks: blocks, ai_body: ai_body, first_name: first_name).render
  end

  test "static run (no ai block) still renders greeting + remaining blocks" do
    out = render([{ "id" => "t", "type" => "text", "content" => "hello" }], first_name: "Sam")
    assert_includes out[:html], "Hi Sam,"
    assert_includes out[:html], "hello"
    assert_includes out[:text], "Hi Sam,"
    assert_includes out[:text], "hello"
    # ai_body is unused when there's no ai block
    assert_not_includes out[:html], "Body text."
  end

  test "static run with only a signature renders greeting + sig" do
    out = render(
      [{ "id" => "s", "type" => "text", "content" => "— Garry", "style" => "signature" }],
      first_name: "Sam"
    )
    assert_includes out[:html], "Hi Sam,"
    assert_includes out[:html], "— Garry"
  end

  test "ai block injects greeting and body" do
    out = render([ai_block], ai_body: "Come to the event.", first_name: "Sam")
    assert_includes out[:html], "Hi Sam,"
    assert_includes out[:html], "Come to the event."
    assert_includes out[:text], "Hi Sam,"
    assert_includes out[:text], "Come to the event."
  end

  test "text block body style renders default paragraph" do
    out = render([ai_block, { "id" => "t", "type" => "text", "content" => "hello" }])
    assert_includes out[:html], "hello"
    assert_includes out[:html], "margin: 0 0 16px"
  end

  test "text block signature style preserves linebreaks" do
    out = render([ai_block, { "id" => "t", "type" => "text", "style" => "signature", "content" => "-Garry\nFounder" }])
    assert_includes out[:html], "white-space: pre-line"
    assert_includes out[:html], "-Garry"
  end

  test "text block disclaimer style is italic gray" do
    out = render([ai_block, { "id" => "t", "type" => "text", "style" => "disclaimer", "content" => "small print" }])
    assert_includes out[:html], "font-style: italic"
    assert_includes out[:html], "small print"
  end

  test "image block with image_url renders img tag" do
    out = render([ai_block, { "id" => "i", "type" => "image", "image_url" => "https://example.com/x.png", "alt" => "alt", "align" => "center" }])
    assert_includes out[:html], "<img"
    assert_includes out[:html], "https://example.com/x.png"
    assert_includes out[:html], "text-align: center"
    assert_includes out[:text], "[alt]"
  end

  test "image block with missing blob degrades to alt text" do
    out = render([ai_block, { "id" => "i", "type" => "image", "blob_id" => 999_999_999, "alt" => "fallback" }])
    assert_includes out[:html], "fallback"
    assert_not_includes out[:html], "<img"
  end

  test "cta button style renders styled anchor" do
    out = render([ai_block, { "id" => "c", "type" => "cta", "style" => "button", "label" => "RSVP", "url" => "https://example.com/rsvp" }])
    assert_includes out[:html], "background-color: #b45309"
    assert_includes out[:html], "RSVP"
    assert_includes out[:html], "https://example.com/rsvp"
  end

  test "cta link style renders inline link" do
    out = render([ai_block, { "id" => "c", "type" => "cta", "label" => "Tickets", "url" => "https://example.com/t" }])
    assert_includes out[:html], "Tickets:"
    assert_includes out[:html], %(href="https://example.com/t")
    assert_includes out[:text], "Tickets: https://example.com/t"
  end

  test "divider thin renders 1px hr" do
    out = render([ai_block, { "id" => "d", "type" => "divider" }])
    assert_includes out[:html], "border-top: 1px solid #E2DFDA"
    assert_includes out[:text], "---"
  end

  test "divider thick renders 2px hr" do
    out = render([ai_block, { "id" => "d", "type" => "divider", "weight" => "thick" }])
    assert_includes out[:html], "border-top: 2px solid #6B6355"
  end

  test "full composition renders all blocks in order" do
    blocks = [
      ai_block,
      { "id" => "t", "type" => "text", "style" => "signature", "content" => "-Garry" },
      { "id" => "c", "type" => "cta", "label" => "RSVP", "url" => "https://example.com/r", "style" => "button" }
    ]
    out = render(blocks, ai_body: "Body.", first_name: "Pat")
    ai_pos = out[:html].index("Body.")
    sig_pos = out[:html].index("-Garry")
    cta_pos = out[:html].index("RSVP")
    assert ai_pos && sig_pos && cta_pos
    assert ai_pos < sig_pos
    assert sig_pos < cta_pos
    assert_not_includes out[:html], "<html>"
    assert_not_includes out[:html], "<body>"
  end

  test "first_name fallback when blank" do
    out = render([ai_block], first_name: "")
    assert_includes out[:html], "Hi there,"
  end

  test "render_block returns just the block's HTML with no greeting or AI prelude" do
    renderer = EmailBlockRenderer.new(blocks: [], ai_body: "", first_name: "Sam")
    out = renderer.render_block({ "id" => "t", "type" => "text", "content" => "hello" })
    assert_includes out[:html], "hello"
    assert_not_includes out[:html], "Hi Sam,"
    assert_not_includes out[:html], "Hi there,"
    assert_equal "hello\n", out[:text]
  end

  test "render_block handles signature, cta, and image types" do
    renderer = EmailBlockRenderer.new(blocks: [], ai_body: "", first_name: "Sam")
    sig = renderer.render_block({ "id" => "s", "type" => "text", "style" => "signature", "content" => "-Garry\nFounder" })
    assert_includes sig[:html], "-Garry"
    assert_includes sig[:html], "Founder"
    assert_not_includes sig[:html], "Hi Sam,"

    cta = renderer.render_block({ "id" => "c", "type" => "cta", "label" => "Tickets", "url" => "https://example.com/t" })
    assert_includes cta[:html], "Tickets:"
    assert_includes cta[:html], "https://example.com/t"
  end
end
