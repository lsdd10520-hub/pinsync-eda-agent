'use strict';

/**
 * 主流 MCU 规格知识库（涵盖电源轨、5V 耐压集合、Boot/Strapping 脚、调试脚与外设复用映射）
 */
const STM32F103_FT_PINS = new Set([
  'PA8', 'PA9', 'PA10', 'PA11', 'PA12', 'PA13', 'PA14', 'PA15',
  'PB2', 'PB3', 'PB4', 'PB6', 'PB7', 'PB8', 'PB9', 'PB10',
  'PB11', 'PB12', 'PB13', 'PB14', 'PB15',
]);

const MCU_PROFILES = [
  {
    id: 'stm32f103c8t6',
    family: 'STM32F1',
    platformDefault: 'stm32hal',
    match: /STM32F103C[8B]|STM32F103/i,
    vddNominal: 3.3,
    vddMax: 3.6,
    allGpioPattern: /^P[A-D]\d+$/i,
    normalizePinName(pin) {
      const text = `${pin.pinName || ''} ${pin.pinNumber || ''}`.toUpperCase();
      const m = text.match(/\b(P[A-D]\d{1,2})\b/);
      return m ? m[1] : (pin.pinName || '').toUpperCase().trim();
    },
    isFiveVoltTolerant(gpio) {
      return STM32F103_FT_PINS.has(gpio);
    },
    isPowerPin(pin) {
      return /^(VDD|VDDA|VBAT)$/i.test(pin.pinName);
    },
    isGroundPin(pin) {
      return /^(VSS|VSSA)$/i.test(pin.pinName);
    },
    bootOrStrapPins: [
      { match: /^BOOT0$/i, role: 'BOOT0', requireDefined: true, recommendPull: 'GND', resistor: '10kΩ', desc: 'BOOT0 悬空会导致 MCU 随机无法从主 Flash 启动' },
      { match: /^NRST$/i, role: 'NRST', requireDefined: false, recommendPull: '3V3', resistor: '10kΩ', desc: '建议 NRST 接 100nF 复位滤波电容到 GND' },
    ],
    debugPins: {
      PA13: 'SWDIO',
      PA14: 'SWCLK',
    },
    uartPins: {
      PA9: { port: 'USART1', dir: 'TX' },
      PA10: { port: 'USART1', dir: 'RX' },
      PA2: { port: 'USART2', dir: 'TX' },
      PA3: { port: 'USART2', dir: 'RX' },
      PB10: { port: 'USART3', dir: 'TX' },
      PB11: { port: 'USART3', dir: 'RX' },
    },
    i2cPins: {
      PB6: { port: 'I2C1', signal: 'SCL' },
      PB7: { port: 'I2C1', signal: 'SDA' },
      PB8: { port: 'I2C1_REMAP', signal: 'SCL' },
      PB9: { port: 'I2C1_REMAP', signal: 'SDA' },
      PB10: { port: 'I2C2', signal: 'SCL' },
      PB11: { port: 'I2C2', signal: 'SDA' },
    },
    spiPins: {
      PA4: { port: 'SPI1', signal: 'NSS' },
      PA5: { port: 'SPI1', signal: 'SCK' },
      PA6: { port: 'SPI1', signal: 'MISO' },
      PA7: { port: 'SPI1', signal: 'MOSI' },
      PB12: { port: 'SPI2', signal: 'NSS' },
      PB13: { port: 'SPI2', signal: 'SCK' },
      PB14: { port: 'SPI2', signal: 'MISO' },
      PB15: { port: 'SPI2', signal: 'MOSI' },
    },
    adcPins: new Set(['PA0', 'PA1', 'PA2', 'PA3', 'PA4', 'PA5', 'PA6', 'PA7', 'PB0', 'PB1']),
    spareCandidatePins: ['PA4', 'PA6', 'PA7', 'PA8', 'PB0', 'PB1', 'PB12', 'PB13', 'PB14', 'PB15', 'PC13'],
  },
  {
    id: 'esp32-s3-wroom-1',
    family: 'ESP32-S3',
    platformDefault: 'espidf',
    match: /ESP32[-_ ]?S3/i,
    vddNominal: 3.3,
    vddMax: 3.6,
    allGpioPattern: /^(IO|GPIO)\d+$/i,
    normalizePinName(pin) {
      const text = `${pin.pinName || ''} ${pin.pinNumber || ''}`.toUpperCase();
      let m = text.match(/\bGPIO(\d{1,2})\b/);
      if (m) return `GPIO${m[1]}`;
      m = text.match(/\bIO(\d{1,2})\b/);
      if (m) return `GPIO${m[1]}`;
      m = text.match(/\b(TXD0|RXD0)\b/);
      if (m) return m[1] === 'TXD0' ? 'GPIO43' : 'GPIO44';
      return (pin.pinName || '').toUpperCase().trim();
    },
    isFiveVoltTolerant() {
      return false; // ESP32-S3 全系 IO 均不支持 5V 耐压
    },
    isPowerPin(pin) {
      return /^(3V3|VDD|3\.3V)$/i.test(pin.pinName);
    },
    isGroundPin(pin) {
      return /^(GND|EP|EPAD)$/i.test(pin.pinName);
    },
    bootOrStrapPins: [
      { match: /^EN$/i, role: 'EN', requireDefined: true, recommendPull: '3V3', resistor: '10kΩ', desc: 'EN 使能复位脚建议接 10kΩ 上拉到 3.3V 与 100nF~1uF 到 GND' },
    ],
    debugPins: {
      GPIO19: 'USB_D-',
      GPIO20: 'USB_D+',
    },
    uartPins: {
      GPIO43: { port: 'UART0', dir: 'TX' },
      GPIO44: { port: 'UART0', dir: 'RX' },
    },
    i2cPins: {}, // ESP32-S3 支持任意 GPIO 矩阵，靠网络名和外设引脚语义推断
    spiPins: {},
    adcPins: new Set(['GPIO1', 'GPIO2', 'GPIO3', 'GPIO4', 'GPIO5', 'GPIO6', 'GPIO7', 'GPIO8', 'GPIO9', 'GPIO10']),
    reservedPsramPins: new Set(['GPIO35', 'GPIO36', 'GPIO37']),
    spareCandidatePins: ['GPIO4', 'GPIO5', 'GPIO6', 'GPIO7', 'GPIO15', 'GPIO16', 'GPIO17', 'GPIO18', 'GPIO21', 'GPIO47', 'GPIO48'],
  },
  {
    id: 'ch32v203c8t6',
    family: 'CH32V203',
    platformDefault: 'stm32hal',
    match: /CH32V203/i,
    vddNominal: 3.3,
    vddMax: 3.6,
    allGpioPattern: /^P[A-D]\d+$/i,
    normalizePinName(pin) {
      const text = `${pin.pinName || ''} ${pin.pinNumber || ''}`.toUpperCase();
      const m = text.match(/\b(P[A-D]\d{1,2})\b/);
      return m ? m[1] : (pin.pinName || '').toUpperCase().trim();
    },
    isFiveVoltTolerant(gpio) {
      return STM32F103_FT_PINS.has(gpio);
    },
    isPowerPin(pin) {
      return /^(VDD|VDDA|VBAT)$/i.test(pin.pinName);
    },
    isGroundPin(pin) {
      return /^(VSS|VSSA)$/i.test(pin.pinName);
    },
    bootOrStrapPins: [
      { match: /^BOOT0$/i, role: 'BOOT0', requireDefined: true, recommendPull: 'GND', resistor: '10kΩ', desc: 'BOOT0 必须确定电平，避免无法从用户 Flash 启动' },
    ],
    debugPins: {
      PA13: 'SWDIO',
      PA14: 'SWCLK',
    },
    uartPins: {
      PA9: { port: 'USART1', dir: 'TX' },
      PA10: { port: 'USART1', dir: 'RX' },
      PA2: { port: 'USART2', dir: 'TX' },
      PA3: { port: 'USART2', dir: 'RX' },
    },
    i2cPins: {
      PB6: { port: 'I2C1', signal: 'SCL' },
      PB7: { port: 'I2C1', signal: 'SDA' },
      PB10: { port: 'I2C2', signal: 'SCL' },
      PB11: { port: 'I2C2', signal: 'SDA' },
    },
    spiPins: {
      PA5: { port: 'SPI1', signal: 'SCK' },
      PA6: { port: 'SPI1', signal: 'MISO' },
      PA7: { port: 'SPI1', signal: 'MOSI' },
    },
    adcPins: new Set(['PA0', 'PA1', 'PA2', 'PA3', 'PA4', 'PA5', 'PA6', 'PA7', 'PB0', 'PB1']),
    spareCandidatePins: ['PA4', 'PA6', 'PA8', 'PB0', 'PB1', 'PB12', 'PB13', 'PC13'],
  },
];

/**
 * 识别原理图中的主控 MCU 器件与匹配规格
 */
function detectMcuComponents(components) {
  const results = [];
  for (const comp of components) {
    const label = `${comp.title} ${comp.manufacturerPart} ${comp.value}`;
    for (const profile of MCU_PROFILES) {
      if (profile.match.test(label)) {
        results.push({ component: comp, profile });
        break;
      }
    }
  }
  return results;
}

module.exports = {
  MCU_PROFILES,
  detectMcuComponents,
};
