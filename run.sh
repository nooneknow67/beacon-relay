#!/bin/sh
set -eu

# 前台运行，端口取运行时环境变量 PORT（云端为 8000）
exec node server.mjs
