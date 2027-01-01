# Elegoo PWM LED oscilloscope test

This is a visual instructional model, not a fabrication design. It shows a safe 5 V circuit for trying a Rigol DHO804 with an Elegoo Uno-compatible board.

## Wire the circuit

1. Use the breadboard markings: columns **1–30** run left to right and rows **a–j** run front to back. The outer rails are **−** (blue), and the inner rails are **+** (red), with holes grouped in five.
2. Put the **230 Ω resistor between 8c and 14c**. Its five bands are **red–orange–black–black–brown**: 230 × 1 Ω, with the separated brown band indicating **±1% tolerance**.
3. Connect Arduino **pin 9** to **8c** with the red jumper.
4. Connect **14c** to the LED **anode (long leg) at 22c**.
5. Connect the LED **cathode (short leg) at 23c** to the front **− rail**.
6. Connect Arduino **GND** to the same front **− rail**.
7. Put the scope **red probe tip on 8c**, the pin 9 side of the resistor.
8. Put the scope **black ground clip on the front − rail near column 6**.

The model uses numbered part names in the 3D Build parts tree to follow this order. The breadboard uses standard **2.54 mm pitch**, raised 1–30 and a–j labels, and **420** individual tie-point markers. Use the actual pin labels on your Elegoo board and the printed coordinates on your physical breadboard.

## Black Elegoo power module

The model includes a simplified reference envelope of the black module in your photo, including its USB input, barrel jack, switch, regulators, headers, and voltage labels. The photo does not verify the exact pinout, so the module is **not wired** in this first test. Power the Arduino by USB and leave the module disconnected until its exact model and printed pin labels are confirmed. Never connect two power supplies to the same rail.

## Upload the Arduino sketch

```cpp
void setup() {
  pinMode(9, OUTPUT);
  analogWrite(9, 128);
}

void loop() {}
```

On an Uno R3, pin 9 produces approximately **490 Hz** PWM. A value of 128 gives approximately **50% duty cycle**. Try 64 and 192 to see roughly 25% and 75% duty cycle.

## Scope starting point

- CH1: **DC coupling**.
- Probe attenuation: match the physical probe switch, commonly **10×**.
- Vertical: **1 V/div**.
- Horizontal: **500 µs/div**.
- Trigger: **CH1, rising edge, about 2.5 V**.

Expected result: a **0–5 V square wave**, approximately **490 Hz** on an Uno R3. Use the scope's measurement functions to read frequency and duty cycle.

## Safety

Use only the kit's low-voltage 5 V circuits for this exercise. Connect the scope ground clip to circuit GND, use only one ground clip, and do not probe mains voltage.
