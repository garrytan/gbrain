#!/bin/bash
INPUT=$(cat)
FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // empty')

if [[ "$FILE_PATH" == *.rb ]]; then
  bundle exec rubocop -A "$FILE_PATH" 2>&1
fi

exit 0
