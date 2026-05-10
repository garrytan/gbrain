defmodule GBrain.Memories.IngestTest do
  use ExUnit.Case, async: true

  alias GBrain.Memories.Ingest

  describe "decide_kind/2" do
    test "markdown by extension" do
      assert Ingest.decide_kind("notes.md", nil) == :markdown
      assert Ingest.decide_kind("notes.markdown", nil) == :markdown
      assert Ingest.decide_kind("notes.mdx", nil) == :markdown
      assert Ingest.decide_kind("NOTES.MD", nil) == :markdown
    end

    test "text by extension" do
      assert Ingest.decide_kind("readme.txt", nil) == :text
      assert Ingest.decide_kind("readme.TXT", nil) == :text
    end

    test "pdf by extension or mime" do
      assert Ingest.decide_kind("paper.pdf", nil) == :pdf
      assert Ingest.decide_kind("paper", "application/pdf") == :pdf
      assert Ingest.decide_kind("paper.PDF", nil) == :pdf
    end

    test "image by extension" do
      assert Ingest.decide_kind("a.png", nil) == :image
      assert Ingest.decide_kind("a.jpg", nil) == :image
      assert Ingest.decide_kind("a.jpeg", nil) == :image
      assert Ingest.decide_kind("a.gif", nil) == :image
      assert Ingest.decide_kind("a.webp", nil) == :image
    end

    test "image by mime falls through when extension is unknown" do
      assert Ingest.decide_kind("photo", "image/png") == :image
      assert Ingest.decide_kind("photo", "image/heic") == :image
    end

    test "text by mime falls through when extension is unknown" do
      assert Ingest.decide_kind("notes", "text/markdown") == :text
      assert Ingest.decide_kind("notes", "text/plain") == :text
    end

    test "unsupported for everything else" do
      assert Ingest.decide_kind("video.mp4", nil) == :unsupported
      assert Ingest.decide_kind("song.mp3", nil) == :unsupported
      assert Ingest.decide_kind("mystery", nil) == :unsupported
      assert Ingest.decide_kind("mystery", "application/octet-stream") == :unsupported
    end
  end
end
