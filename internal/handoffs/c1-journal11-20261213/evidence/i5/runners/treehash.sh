#!/bin/bash
cd /code/garrytan/gbrain && rm -f /var/tmp/ev/idx && GIT_INDEX_FILE=/var/tmp/ev/idx git read-tree HEAD && GIT_INDEX_FILE=/var/tmp/ev/idx git add -A && GIT_INDEX_FILE=/var/tmp/ev/idx git write-tree
