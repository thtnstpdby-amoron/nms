const PHOTO_SIDE = 1600;

/** A phone photo has many megabytes: a smaller JPEG is enough to see what is on it. */
export async function shrinkPhoto(file) {
    const image = await createImageBitmap(file).catch(() => { throw new Error(`${file.name} is not a picture this browser can read.`); });
    const scale = Math.min(1, PHOTO_SIDE / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    return new Promise((ok, bad) => canvas.toBlob(b => b ? ok(b) : bad(new Error('The picture could not be made smaller.')), 'image/jpeg', 0.82));
}
