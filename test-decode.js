#!/usr/bin/gjs -m
// Self-check: gjs -m test-decode.js
import {decodeBattery} from './hidBattery.js';

const eq = (got, want, what) => {
    if (JSON.stringify(got) !== JSON.stringify(want))
        throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

eq(decodeBattery(50), {level: 50, charging: false}, 'dongle mid');
eq(decodeBattery(100), {level: 100, charging: false}, 'dongle full');
eq(decodeBattery(151), {level: 51, charging: true}, 'wired calibration point 1');
eq(decodeBattery(228), {level: 100, charging: true}, 'wired calibration point 2');
eq(decodeBattery(255), {level: 100, charging: true}, 'wired clamped');
print('ok');
