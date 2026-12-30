# Inline comments and screenshots

Replies and lifecycle notes support text and screenshots in document order. Users paste or choose PNG, JPEG or WebP images at the caret, continue typing, select, delete and undo. Images stay visible inline; clicking selects the image without opening a Webview preview dialog. Use a compact Tiptap editing engine with paragraphs, text, line breaks, images and undo; controls remain TDesign and styling follows the IDE. Pasted HTML becomes plain text, and remote image insertion is not accepted.

Images remain local until explicit submission. Send ordered text/image-reference blocks and local drafts to the Host, never arbitrary editor HTML. Validate references before upload, escape text and generate only known image tags. Removing an image edits the local draft and does not delete a server file. Disabled editing and failed submissions preserve the document.

Copy/cut within the editor writes the selected text and local screenshots in document order to a versioned custom clipboard format, alongside plain text. Pasting into another Bug, task or requirement editor restores those local images inline without uploading or fetching them. Validate this format as untrusted input: accept only paragraphs, plain text, line breaks and PNG/JPEG/WebP base64 image sources; reject scripts, remote URLs and SVG, falling back to ordinary text/files. Arbitrary external clipboard HTML still becomes plain text. Cutting is disabled during submission/image reads. Navigating away retains drafts according to the [work-item action contract](vscode-work-item-actions.md).

Server upload permissions and size limits determine image acceptance. The editor has no fixed image-count limit. Keep type, base64 and binary-signature checks; offline submissions are disabled.

Upload via the authenticated editor controller using one uid and session for the complete submission. Only after every image succeeds, submit the comment with uploaded URLs in the original text/image order and the same uid. Lifecycle operations still require Host confirmation. Reject unsafe URLs and session changes; never automatically retry an ambiguous upload POST. An upload followed by failed submission can leave an unassociated server file; no generic automatic deletion/rollback is implemented.

Use the validated upload URL, including deployment prefix and returned query parameters. Do not manufacture browser-editor-specific attributes or hardcode onlybody parameters. Server normalization relies on the generated src attribute and upload association, not the local editor's DOM representation. See [upload protocol and source evidence](../research/zentao-comment-image-upload.md).

Cover caret order, multiple images, text escaping, invalid references rejected before upload, image-only replies, deletion/undo, stale drafts and upload-failure write prevention. Browser checks cover real caret behavior, dark narrow panels and image hit targets.
