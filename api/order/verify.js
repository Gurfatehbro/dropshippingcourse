const handleRequest = require('../../server.js');

module.exports = async (req, res) => {
  req.endpoint = '/api/order/verify';
  return handleRequest(req, res);
};
