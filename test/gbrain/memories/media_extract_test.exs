defmodule GBrain.Memories.MediaExtractTest do
  use ExUnit.Case, async: true

  alias GBrain.Memories.MediaExtract

  describe "extraction_prompt/1" do
    test "embeds the filename verbatim" do
      assert MediaExtract.extraction_prompt("garry-tan-talk.pdf") =~ "garry-tan-talk.pdf"
    end

    test "asks for markdown output, not commentary" do
      prompt = MediaExtract.extraction_prompt("doc.pdf")
      assert prompt =~ "markdown"
      assert prompt =~ ~r/no preamble|no commentary/i
    end

    test "asks for verbatim quotes (anti-summarization rule)" do
      assert MediaExtract.extraction_prompt("doc.pdf") =~ ~r/verbatim/i
    end

    test "asks for a key-entities tail section" do
      prompt = MediaExtract.extraction_prompt("doc.pdf")
      assert prompt =~ "Key entities"
    end
  end

  describe "extract/3 — error paths (no API call required)" do
    test "rejects unsupported mime types" do
      assert {:error, {:unsupported_mime, "audio/mpeg"}} =
               MediaExtract.extract("song.mp3", <<0, 0>>, "audio/mpeg")

      assert {:error, {:unsupported_mime, "video/mp4"}} =
               MediaExtract.extract("clip.mp4", <<0, 0>>, "video/mp4")
    end

    test "returns :no_anthropic_api_key when env var is missing" do
      original = System.get_env("ANTHROPIC_API_KEY")
      System.delete_env("ANTHROPIC_API_KEY")

      try do
        assert {:error, :no_anthropic_api_key} =
                 MediaExtract.extract("doc.pdf", <<0, 0>>, "application/pdf")
      after
        if original, do: System.put_env("ANTHROPIC_API_KEY", original)
      end
    end

    test "returns :no_anthropic_api_key when env var is empty" do
      original = System.get_env("ANTHROPIC_API_KEY")
      System.put_env("ANTHROPIC_API_KEY", "")

      try do
        assert {:error, :no_anthropic_api_key} =
                 MediaExtract.extract("doc.pdf", <<0, 0>>, "application/pdf")
      after
        case original do
          nil -> System.delete_env("ANTHROPIC_API_KEY")
          v -> System.put_env("ANTHROPIC_API_KEY", v)
        end
      end
    end
  end
end
