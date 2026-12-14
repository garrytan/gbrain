#!/bin/bash
cd /code/garrytan/gbrain && rm -f /var/tmp/j13/idx && GIT_INDEX_FILE=/var/tmp/j13/idx git read-tree HEAD && GIT_INDEX_FILE=/var/tmp/j13/idx git add -A && GIT_INDEX_FILE=/var/tmp/j13/idx git write-tree
