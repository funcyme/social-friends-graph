/*
 * Compatibility shim: the parsers used to live in this single file. They
 * now live one-per-service in services/ (see registry.js in this folder),
 * which registers the combined API as the global `SFGParsers` in the
 * browser. This file only exists so Node consumers can keep requiring it.
 */
'use strict';
module.exports = require('./registry.js');
