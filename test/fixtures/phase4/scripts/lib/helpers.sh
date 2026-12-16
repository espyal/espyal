#!/bin/sh
# POSIX helpers, sourced by workflow steps.
greet() {
  printf 'hello %s\n' "$1"
}
