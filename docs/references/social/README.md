# Social preview

`index.html` is the source for the GitHub social preview (the image GitHub shows when the repo link is shared). It is a 1280x640 page with three layouts:

- `?v=devices`: text on the left, desktop and phone on the right
- `?v=type` (default, used for `pichamber-social-preview.png`): centered logo, name and slogan, with the product faded in underneath
- `?v=stage`: name and slogan on top, desktop and phone rising from the bottom

Colors come from `packages/ui/src/lib/theme/themes/pichamber-dark.json`. The screenshots are crops of `../readme/multi-device.webp`, so the image updates when that capture does.

## Render

From this folder, with Chrome or Edge:

```sh
chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1280,640 --virtual-time-budget=3000 \
  --screenshot=pichamber-social-preview.png "file://$PWD/index.html?v=type"
```

On Windows the binary is `C:\Program Files\Google\Chrome\Application\chrome.exe`. The page uses system fonts (Segoe UI on Windows, SF on macOS), so a render on another OS looks slightly different. Check that the result is 1280x640 and under 1 MB.

## Upload

GitHub does not read this from the repo. Upload the PNG in the repo's Settings, General, Social preview, Edit, Upload an image.
