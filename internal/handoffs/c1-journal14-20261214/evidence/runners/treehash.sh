#!/bin/bash
cd /code/garrytan/gbrain && rm -f /var/tmp/j14/runners/idx && GIT_INDEX_FILE=/var/tmp/j14/runners/idx git read-tree HEAD && GIT_INDEX_FILE=/var/tmp/j14/runners/idx git add -A && GIT_INDEX_FILE=/var/tmp/j14/runners/idx git write-tree
