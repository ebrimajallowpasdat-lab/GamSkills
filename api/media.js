"use strict";

const sharp = require("sharp");

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

class InvalidImageError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
    }
}

async function normalizeImage(encodedImage) {
    if (typeof encodedImage !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedImage)) {
        throw new InvalidImageError("Choose a valid JPEG, PNG, or WebP photo.");
    }
    const inputImage = Buffer.from(encodedImage, "base64");
    if (inputImage.length === 0 || inputImage.length > MAX_IMAGE_BYTES ||
        inputImage.toString("base64") !== encodedImage) {
        throw new InvalidImageError("Photo must be smaller than 4 MB.");
    }
    const isJpeg = inputImage[0] === 0xff && inputImage[1] === 0xd8 && inputImage[2] === 0xff;
    const isPng = inputImage.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isWebp = inputImage.toString("ascii", 0, 4) === "RIFF" &&
        inputImage.toString("ascii", 8, 12) === "WEBP";
    if (!isJpeg && !isPng && !isWebp) {
        throw new InvalidImageError("Only JPEG, PNG, or WebP photos are supported.");
    }
    try {
        return await sharp(inputImage, { limitInputPixels: 20_000_000 })
            .rotate()
            .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
            .jpeg({ quality: 85 })
            .toBuffer();
    } catch {
        throw new InvalidImageError("This image could not be processed. Choose a valid JPEG, PNG, or WebP photo.");
    }
}

module.exports = { InvalidImageError, normalizeImage };
