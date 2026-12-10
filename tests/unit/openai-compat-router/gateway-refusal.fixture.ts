export const accountReason = 'Account suspended. See https://help.example/guide?page=2.'
export const gatewayRefusal = `${accountReason} Reset: https://gateway.example/reset?signature=signed-fixture. "Authorization": "Bearer other-fixture"\n    at verify (/srv/check.js:12:7)\n    at dispatch (/srv/app.js:32:4)`
export const privateDiagnostics = /signed-fixture|other-fixture|check\.js|app\.js/
