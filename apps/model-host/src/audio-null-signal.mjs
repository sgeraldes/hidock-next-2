// PCM16 at 16 kHz. Keep channel clocks separate: opposite-phase speech
// disappears on a mono mix. The decoder can split a sample across chunks.
const samplesPerWindow = 160;
const thresholds = [-70, -60, -50, -40, -30, -20];
const limits = thresholds.map(db => 32768 ** 2 * 10 ** (db / 10));
const floorSamples = 1600; // 100 ms at the meter's 16 kHz input rate
const peakFloorLimit = 32768 * 10 ** (-45 / 20);
class Channel {
    power = 0;
    peak = 0;
    windowPeak = 0;
    impulses = 0;
    nonzero = 0;
    windows = 0;
    counts = thresholds.map(() => 0);
    runs = thresholds.map(() => 0);
    longest = thresholds.map(() => 0);
    floorPower = 0;
    floorFrames = 0;
    floorLevels = [];
    noiseFloor() {
        if (this.peak === 0 || this.peak >= peakFloorLimit || this.floorLevels.length < 100)
            return null;
        const levels = this.floorLevels.sort((a, b) => a - b);
        const percentile = (fraction) => levels[Math.floor(fraction * (levels.length - 1))];
        const p10 = percentile(0.10);
        const medianDbfs = percentile(0.50);
        const p90 = percentile(0.90);
        const maxRmsDbfs = this.floorFrames
            ? Math.max(levels[levels.length - 1], this.floorDbfs())
            : levels[levels.length - 1];
        const spread = p90 - p10;
        // A stable, low-level envelope is reason to withhold an external request.
        // This is an ambiguity check, never proof that speech is absent.
        if (!Number.isFinite(spread) || medianDbfs > -65 || spread < 0.25 || spread > 3 ||
            maxRmsDbfs - medianDbfs > 6)
            return null;
        return { medianDbfs, p10, p90, maxRmsDbfs };
    }
    floorDbfs() {
        return 10 * Math.log10(this.floorPower / this.floorFrames / 32768 ** 2);
    }
    endWindow(size) {
        this.windows++;
        this.floorPower += this.power;
        this.floorFrames += size;
        if (this.floorFrames === floorSamples) {
            this.floorLevels.push(this.floorDbfs());
            this.floorFrames = 0;
            this.floorPower = 0;
        }
        if (this.power > 0) {
            this.nonzero++;
            // Impulses concentrate most of their energy in very few samples.
            if (this.windowPeak ** 2 >= this.power * 0.25)
                this.impulses++;
        }
        this.windowPeak = 0;
        for (let i = 0; i < limits.length; i++) {
            if (this.power >= size * limits[i]) {
                this.counts[i]++;
                this.longest[i] = Math.max(this.longest[i], ++this.runs[i]);
            }
            else
                this.runs[i] = 0;
        }
        this.power = 0;
    }
    verdict() {
        if (this.peak === 0)
            return 'silent';
        const [audible, low, mid, high, strong, loud] = this.counts;
        const n = this.windows;
        // A few impulses surrounded by digital silence. Preserve even a short
        // sustained passage, irrespective of the total length of the recording.
        // One full-scale sample averaged across 160 samples is only -22 dBFS.
        if (this.nonzero === this.impulses && audible <= 25 && this.longest[0] <= 12 &&
            strong > 0 && audible <= strong * 3)
            return 'noise';
        // A short quiet utterance in a long digital pause must also survive
        // when a historical transcript was marked invalid.
        if (audible < n / 2)
            return 'activity';
        // Sparse transients over a quiet floor require independent corroboration.
        // A low average level, even over several hours, is insufficient on its own.
        if (n >= 3000 && low <= n * 0.16 && mid <= n * 0.05 && high <= n * 0.01 &&
            strong <= n * 0.001 && loud <= n * 0.0001 && this.longest[1] < 150 &&
            this.longest[2] < 100 && this.longest[3] < 50 && this.longest[4] < 30 &&
            this.longest[5] <= 15)
            return 'quiet';
        return 'activity';
    }
}
export class AudioNullSignal {
    channels;
    frames = 0;
    carry = Buffer.alloc(0);
    constructor(count) {
        if (count !== 1 && count !== 2)
            throw new RangeError('Expected mono or stereo PCM');
        this.channels = Array.from({ length: count }, () => new Channel());
    }
    write(chunk) {
        const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
        const stride = this.channels.length * 2;
        let i = 0;
        while (i + stride <= data.length) {
            for (const channel of this.channels) {
                const sample = data.readInt16LE(i);
                i += 2;
                channel.windowPeak = Math.max(channel.windowPeak, Math.abs(sample));
                channel.peak = Math.max(channel.peak, channel.windowPeak);
                channel.power += sample * sample;
            }
            if (++this.frames % samplesPerWindow === 0) {
                for (const channel of this.channels)
                    channel.endWindow(samplesPerWindow);
            }
        }
        this.carry = Buffer.from(data.subarray(i));
    }
    isComplete(seconds) {
        return this.carry.length === 0 && this.frames > 0 && Number.isFinite(seconds) &&
            seconds > 0 && Math.abs(this.frames / 16000 - seconds) <= 0.1;
    }
    finish(seconds, contradicted) {
        if (!this.isComplete(seconds))
            return null;
        const duration = this.frames / 16000;
        const tail = this.frames % samplesPerWindow;
        if (tail)
            for (const channel of this.channels)
                channel.endWindow(tail);
        const channels = this.channels.map(channel => ({
            kind: channel.verdict(), peak: channel.peak, counts: channel.counts, longest: channel.longest,
            noiseFloor: channel.noiseFloor()
        }));
        const allSilent = channels.every(c => c.kind === 'silent');
        const allAtFloor = !allSilent && channels.every(c => c.kind === 'silent' || c.noiseFloor);
        if (!allAtFloor && channels.some(c => c.kind === 'activity' || (c.kind === 'quiet' && !contradicted)))
            return null;
        const category = allSilent ? 'silent' : allAtFloor ? 'quiet-floor' : 'noise';
        return { category, duration, channels, thresholds, windowMs: 10, contradicted };
    }
}
