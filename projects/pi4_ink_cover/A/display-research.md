# Display research — SELECTED

Project / revision: Raspberry Pi 4 e-ink top cover / A
Checked: 2027-01-01
Status: Owner confirmed this display and Spain as the delivery country on 2027-01-01. No purchase made.

## Recommended option

**Waveshare 2.13inch e-Paper HAT+**, manufacturer SKU **27467**, BerryBase product **WS-27467**.

- BerryBase listed **€19.90 including VAT, plus shipping**, **81 pieces available**, **1–3 days** when checked.
- BerryBase published **€9.90 DHL Parcel delivery to EU countries for orders under €250**, with free shipping from €250. One display therefore totals **€29.80 delivered to Spain** at the published rate; checkout has not been run. Shipping source: https://www.berrybase.de/en/footer/information/payment-dispatch/
- BerryBase states compatibility with Raspberry Pi models with a 40-pin GPIO header. Waveshare states “Compatible With Raspberry Pi Series Boards” and shows the standard 40-pin header. Pi 4 compatibility is therefore supported by the published interface, but has not been physically tested in this project.
- Monochrome black/white, 250 × 122 pixels, SPI, 3.3 V.
- Published outline: 65 × 30.5 mm; display area: 48.55 × 23.70 mm.
- Published full refresh: 2 s; partial refresh: 0.3 s.
- Includes DS3231 RTC, EEPROM, mounting holes and a battery connector. These extra functions are not required by the current concept.
- Best fit for the request because it combines low price, enough listed stock for a small batch, current vendor documentation and monochrome refresh performance.

Sources:
- Seller, price, stock and compatibility: https://www.berrybase.de/en/waveshare-2.13-inch-e-paper-hat-250x122-spi-rtc-immersion-gold-3.3v
- Manufacturer specifications and Raspberry Pi series compatibility: https://www.waveshare.com/2.13inch-e-paper-hat-plus.htm

## Alternatives checked

| Listing | Observed offer | Reason not selected |
|---|---|---|
| BerryBase RPI-EINK21, 2.13inch e-Paper HAT | €14.90 plus shipping; 80 available; 1–3 days | Cheaper, but the seller listing names Pi 2B/3B/Zero compatibility and does not explicitly claim Pi 4 support. Could be reconsidered only with confirmed Pi 4 compatibility and exact revision. https://www.berrybase.de/en/2.13-250-122-epaper-display-hat-for-raspberry-pi |
| Eckstein WS12915, 2.13inch e-Paper HAT | €17.84 plus shipping | Listing names Zero/2B/3B/3B+ rather than Pi 4; revision supplied is not guaranteed. https://eckstein-shop.de/Waveshare-213-inch-250x122-E-Ink-Display-HAT-for-Raspberry-Pi-SPI-EN |
| Welectron WS3-013448, 2.13inch e-Paper HAT (B) | €17.90 plus shipping; low stock; 1–3 days in Germany | Raspberry Pi series support is stated, but it is red/black/white with 212 × 104 resolution and a published 15 s full refresh. https://www.welectron.com/Waveshare-13448-213inch-e-Paper-HAT-B |
| Amazon.es ASIN B0BFQGN6X4, 2.13inch e-Paper HAT V4 | €20.50 plus €5.99 delivery in the current session; only 1 left | Explicitly names Pi 4B and V4, but the displayed total was €26.49 and one-unit stock does not suit a small batch. https://www.amazon.es/dp/B0BFQGN6X4 |

Prices, stock and delivery are web observations, not reserved offers. The delivery country is Spain; the published EU shipping rate is recorded, but no checkout total has been verified.

## Decision gate and remaining evidence

The owner confirmed the HAT+ as the requirements baseline. Before CAD, obtain the actual unit or controlled vendor drawing, including height, mounting-hole pattern, connector keepouts and the panel revision. Verify Pi 4 OS/HAT+ EEPROM behaviour and SPI operation during electronics verification; no power-on test has been run.
