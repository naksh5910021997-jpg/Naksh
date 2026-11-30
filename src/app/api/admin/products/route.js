import { NextResponse } from 'next/server';
import connectDB from '@/lib/mongodb';
import Product from '@/models/Product';
import { authMiddleware } from '@/middleware/auth';
import { deleteMultipleImages, uploadImage } from '@/lib/cloudinary';
import { PRODUCT_TYPES, LEGACY_KIDS_SIZES, LEGACY_TROUSER_SIZES, getSizeOptions } from '@/lib/product-config';

function normalizeProductData(data) {
  const garmentType = data.garmentType || 'tshirt';
  const allowedTypes = PRODUCT_TYPES[garmentType];

  if (!allowedTypes) {
    throw new Error('Please select a valid garment type');
  }

  if (!allowedTypes.some(({ value }) => value === data.productType)) {
    throw new Error(`Please select a valid ${garmentType === 'trouser' ? 'trouser' : garmentType === 'hoodie' ? 'hoodie' : 'T-shirt'} type`);
  }

  const sizeType = data.sizeType === 'kids' ? 'kids' : 'adult';
  // Legacy age-wise sizes stay valid so older products can still be saved.
  const allowedSizes = [...getSizeOptions(garmentType, sizeType), ...LEGACY_KIDS_SIZES, ...(garmentType === 'trouser' ? LEGACY_TROUSER_SIZES : [])];
  if (data.sizes?.some(({ size }) => !allowedSizes.includes(String(size)))) {
    throw new Error(`One or more sizes are invalid for ${sizeType === 'kids' ? 'kids ' : ''}${garmentType === 'trouser' ? 'trousers' : garmentType === 'hoodie' ? 'hoodies' : 'T-shirts'}`);
  }

  // Drop empty size chart columns/rows and keep every row the same width as the headings.
  const chart = data.sizeChart || {};
  const keep = (chart.columns || [])
    .map((name, index) => ({ name: String(name ?? '').trim(), index }))
    .filter(({ name, index }) => name || (chart.rows || []).some((row) => String(row?.[index] ?? '').trim()));
  data.sizeChart = {
    columns: keep.map(({ name }) => name),
    rows: (chart.rows || [])
      .map((row) => keep.map(({ index }) => String(row?.[index] ?? '').trim()))
      .filter((row) => row.some(Boolean)),
  };

  data.garmentType = garmentType;
  data.sizeType = sizeType;
  data.basePrice = Number(data.basePrice);
  data.totalStock = (data.sizes || []).reduce((total, size) => total + (Number(size.stock) || 0), 0);
  return data;
}

// GET - Get all products (Admin)
async function getProducts(request) {
  try {
    await connectDB();

    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page')) || 1;
    const limit = parseInt(searchParams.get('limit')) || 20;
    const skip = (page - 1) * limit;
    const status = searchParams.get('status');
    const garmentType = searchParams.get('garmentType');

    let query = {};
    if (status) query.status = status;
    if (garmentType === 'tshirt') {
      query.$or = [{ garmentType: 'tshirt' }, { garmentType: { $exists: false } }];
    } else if (garmentType === 'trouser' || garmentType === 'hoodie') {
      query.garmentType = garmentType;
    }

    const products = await Product.find(query)
      .populate('category', 'name slug')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Product.countDocuments(query);

    return NextResponse.json({
      success: true,
      data: products,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Get products error:', error);
    return NextResponse.json(
      { success: false, message: 'Server error', error: error.message },
      { status: 500 }
    );
  }
}

// route.js mein createProduct function ko aise update karein:
async function createProduct(request) {
  try {
    await connectDB();
    const data = normalizeProductData(await request.json());

    // 1. Data Cleaning: Ensure numbers are actually numbers
    // 2. Slug Generation
    const slug = data.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '') + '-' + Math.random().toString(36).substring(2, 7); // Unique suffix

    // 3. Category Fix: Agar frontend se object aa raha hai toh sirf ID nikalein
    if (data.category && typeof data.category === 'object') {
      data.category = data.category._id;
    }

    const product = await Product.create({
      ...data,
      slug,
    });

    return NextResponse.json({ success: true, data: product }, { status: 201 });
  } catch (error) {
    console.error("DETAILED_ERROR:", error); // Terminal mein check karein

    // Specific validation error message bhejien
    return NextResponse.json({
      success: false,
      message: error.message,
      error: error.errors // Yeh aapko batayega kaunsi field missing hai
    }, { status: 400 }); // Status 400 behtar hai agar data galat ho
  }
}

// PUT - Update product (Admin)
async function updateProduct(request) {
  try {
    await connectDB();

    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const data = normalizeProductData(await request.json());

    if (!id) {
      return NextResponse.json(
        { success: false, message: 'Product ID is required' },
        { status: 400 }
      );
    }

    // Update slug if name changed
    if (data.name) {
      data.slug = data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
    }

    const product = await Product.findByIdAndUpdate(
      id,
      { ...data, updatedAt: Date.now() },
      { new: true, runValidators: true }
    );

    if (!product) {
      return NextResponse.json(
        { success: false, message: 'Product not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Product updated successfully',
      data: product,
    });
  } catch (error) {
    console.error('Update product error:', error);
    return NextResponse.json(
      { success: false, message: 'Server error', error: error.message },
      { status: 500 }
    );
  }
}

async function deleteProduct(request) {
  try {
    await connectDB();

    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ success: false, message: 'Product ID is required' }, { status: 400 });
    }

    const product = await Product.findById(id);

    if (!product) {
      return NextResponse.json({ success: false, message: 'Product not found' }, { status: 404 });
    }

    // --- Image ID Collection ---
    const publicIds = [];

    // 1. Main images
    if (product.images?.length > 0) {
      product.images.forEach(img => {
        if (img.publicId) publicIds.push(img.publicId);
      });
    }

    // 2. Color images
    if (product.colors?.length > 0) {
      product.colors.forEach(color => {
        color.images?.forEach(img => {
          if (img.publicId) publicIds.push(img.publicId);
        });
      });
    }

    // --- CONSOLE LOG FOR VERIFICATION ---
    console.log("-----------------------------------------");
    console.log(`🗑️ Deleting Product: ${product.name}`);
    console.log(`📸 Images found to delete: ${publicIds.length}`);
    console.log(`🆔 Public IDs:`, publicIds);
    console.log("-----------------------------------------");

    // Delete from Cloudinary
    if (publicIds.length > 0) {
      // Yahan hum result ko await kar ke log karwa sakte hain
      const cloudinaryResult = await deleteMultipleImages(publicIds);
      console.log("✅ Cloudinary Deletion Result:", cloudinaryResult);
    } else {
      console.log("ℹ️ No images found in Cloudinary for this product.");
    }

    // Delete from DB
    await Product.findByIdAndDelete(id);
    console.log(`🚀 Product ${id} deleted from MongoDB.`);

    return NextResponse.json({
      success: true,
      message: 'Product and associated images deleted successfully',
      deletedImages: publicIds.length,
    });
  } catch (error) {
    console.error('❌ Delete product error:', error);
    return NextResponse.json(
      { success: false, message: 'Server error', error: error.message },
      { status: 500 }
    );
  }
}

// Export with auth middleware
export const GET = (request) => authMiddleware(getProducts, true)(request);
export const POST = (request) => authMiddleware(createProduct, true)(request);
export const PUT = (request) => authMiddleware(updateProduct, true)(request);
export const DELETE = (request) => authMiddleware(deleteProduct, true)(request);
