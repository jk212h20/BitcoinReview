/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/views/**/*.ejs'],
  theme: {
    extend: {
      colors: {
        bitcoin: '#f7931a',
        'bitcoin-dark': '#e8850f',
        cream: '#F5E9D0',
        paper: '#FBF4E4',
        teal: { DEFAULT: '#22A7A2', deep: '#1B5A66' },
        navy: '#1C2B3A',
        burnt: '#E4612A',
        gold: '#F5C02E',
        scarlet: '#E63B2E'
      },
      fontFamily: {
        display: ['Anton', 'Impact', '"Arial Narrow"', 'sans-serif'],
        serifbold: ['Georgia', '"Times New Roman"', 'serif']
      }
    }
  },
  plugins: []
}
