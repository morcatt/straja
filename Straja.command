#!/bin/bash
# Double-click this file on a Mac to start Straja. It runs setup.sh in a Terminal window.
cd "$(dirname "$0")" || exit 1
./setup.sh
echo
read -n 1 -s -r -p "Press any key to close this window."
echo
